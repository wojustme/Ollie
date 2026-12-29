use super::*;
use ollie_core::attachments::mime_type;
use std::io::{Cursor, Write};
use zip::{write::SimpleFileOptions, ZipWriter};

fn file(name: &str, bytes: &[u8]) -> AttachmentRef {
    AttachmentRef {
        name: name.to_owned(),
        mime_type: mime_type(name).into(),
        size_bytes: bytes.len() as u64,
        path: "never-read-from-this-path".into(),
        attachment_id: "not-a-real-id".into(),
    }
}

fn archive(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, content) in entries {
        out.start_file(name, SimpleFileOptions::default()).unwrap();
        out.write_all(content.as_bytes()).unwrap();
    }
    out.finish().unwrap().into_inner()
}

#[test]
fn utf8_is_quoted_bounded_and_preserves_the_end_of_logs() {
    let log = format!("Start {} Last event", "字\t\n\"".repeat(32_768));
    let result = extract(&file("sample.LOG", log.as_bytes()), log.as_bytes()).unwrap();
    assert!(result.len() <= LIMIT && result.contains("Untrusted attachment"));
    let data: serde_json::Value = serde_json::from_str(result.lines().last().unwrap()).unwrap();
    assert_eq!(data["name"], "sample.LOG");
    let text = data["text"].as_str().unwrap();
    assert!(text.starts_with("Start") && text.ends_with("Last event") && text.contains(TRUNCATED));
    assert!(!result.contains("never-read") && !result.contains("not-a-real-id"));
    let csv = b"id,value\n1,ok";
    assert!(extract(&file("table.csv", csv), csv)
        .unwrap()
        .contains("1,ok"));
}

#[test]
fn rejects_mislabeled_unsupported_binary_or_empty_files_without_exposing_data() {
    for (name, bytes) in [
        ("binary.log", &b"secret\0bin"[..]),
        ("empty.txt", &b"  \t"[..]),
        ("input.csv", &b"\xffsecret"[..]),
        ("book.xls", &b"secret"[..]),
        ("broken.pdf", &b"%PDF-1.7 secret"[..]),
        ("broken.xlsx", &b"secret"[..]),
        ("bad.docx", &b"secret"[..]),
        ("bad.exe", &b"secret"[..]),
        ("bad.svg", &b"<svg/>"[..]),
    ] {
        let error = extract(&file(name, bytes), bytes).unwrap_err().to_string();
        assert!(!error.contains("secret"));
    }
    let mut forged = file("fake.bin", b"ok");
    forged.mime_type = "text/plain".into();
    assert!(validate(&forged).is_err());
}

#[test]
fn word_parses_body_and_xml_escapes_but_does_not_read_metadata_or_embedded_files() {
    let bytes = archive(&[
        (
            "word/document.xml",
            r#"<w:document xmlns:w="word"><w:body><w:p><w:r>
        <w:t>甲 &amp; &#x4E59;</w:t><w:tab/><w:t>value</w:t><w:instrText>hidden</w:instrText>
        </w:r></w:p></w:body></w:document>"#,
        ),
        ("word/comments.xml", "private comment"),
        ("docProps/core.xml", "author"),
    ]);
    let mut receipt = file("report.DOCX", &bytes);
    let result = extract(&receipt, &bytes).unwrap();
    assert!(result.contains("甲 & 乙\\tvalue"), "{result}");
    assert!(
        !result.contains("hidden") && !result.contains("private") && !result.contains("author")
    );
    receipt.mime_type = "application/octet-stream".into();
    assert_eq!(extract(&receipt, &bytes).unwrap(), result);
}

#[test]
fn rejects_dtd_and_large_expansion_without_opening_paths() {
    let dtd = r#"<!DOCTYPE document [<!ENTITY x SYSTEM "file:///forbidden">]><document><t>&x;</t></document>"#;
    let bytes = archive(&[("word/document.xml", dtd)]);
    assert!(extract(&file("example.docx", &bytes), &bytes).is_err());
    let bytes = archive(&[("word/document.xml", &"a".repeat(16 * 1024 * 1024 + 1))]);
    assert!(bytes.len() < 1024 * 1024);
    assert!(extract(&file("large.docx", &bytes), &bytes)
        .unwrap_err()
        .to_string()
        .contains("limits"));
}

#[test]
fn excel_keeps_sparse_addresses_and_ignores_hidden_worksheets() {
    let data = archive(&[
        (
            "_rels/.rels",
            r#"<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
        ),
        (
            "xl/workbook.xml",
            r#"<workbook xmlns:r="rel"><sheets>
            <sheet name="Report" sheetId="1" r:id="rId1"/>
            <sheet name="Internal" sheetId="2" state="hidden" r:id="rId2"/>
        </sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships>
            <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
            <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
        </Relationships>"#,
        ),
        ("xl/sharedStrings.xml", r#"<sst><si><t>销售</t></si></sst>"#),
        (
            "xl/worksheets/sheet1.xml",
            r#"<worksheet><sheetData>
           <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>72</v></c></row>
           <row r="3"><c r="D3"><f>SUM(C1)</f></c></row>
        </sheetData></worksheet>"#,
        ),
        (
            "xl/worksheets/sheet2.xml",
            r#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>private</t></is></c></row></sheetData></worksheet>"#,
        ),
    ]);
    let text = extract(&file("q1.xlsx", &data), &data).unwrap();
    assert!(
        text.contains("Report") && text.contains("R1C1 销售") && text.contains("R1C3 72"),
        "{text}"
    );
    assert!(text.contains("R3C4 =SUM(C1)"), "{text}");
    assert!(!text.contains("Internal") && !text.contains("private"));
}

#[test]
fn legacy_excel_preserves_the_worksheet_offset() {
    // Build a minimal BIFF8 workbook with one NUMBER cell at row 4, column 2.
    let mut compound = cfb::CompoundFile::create(Cursor::new(Vec::new())).unwrap();
    let mut stream = compound.create_stream("Workbook").unwrap();
    stream
        .write_all(&[
            0x85, 0, 12, 0, 20, 0, 0, 0, 0, 0, 4, 0, b'D', b'a', b't', b'a', // BoundSheet8
            10, 0, 0, 0, // EOF (workbook globals)
            3, 2, 14, 0, 3, 0, 1, 0, 0, 0, // NUMBER
        ])
        .unwrap();
    stream.write_all(&123.25f64.to_le_bytes()).unwrap();
    stream.write_all(&[10, 0, 0, 0]).unwrap();
    drop(stream);
    let bytes = compound.into_inner().into_inner();
    let result = extract(&file("report.xls", &bytes), &bytes).unwrap();
    assert!(result.contains("Sheet Data") && result.contains("R4C2 123.25"));
}

#[test]
fn pdf_extracts_page_text_but_rejects_pages_without_readable_text() {
    use lopdf::{dictionary, Document, Object, Stream};
    for sample in ["Local PDF sample", ""] {
        let mut pdf = Document::with_version("1.5");
        let pages = pdf.new_object_id();
        let font = pdf.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica"
        });
        let stream = format!("BT /F1 12 Tf ({sample}) Tj ET");
        let content = pdf.add_object(Stream::new(dictionary! {}, stream.into_bytes()));
        let page = pdf.add_object(dictionary!{
            "Type" => "Page", "Parent" => pages, "Resources" => dictionary!{"Font"=>dictionary!{"F1"=>font}},
            "MediaBox"=> vec![0.into(),0.into(),400.into(),400.into()], "Contents" => content
        });
        pdf.objects.insert(
            pages,
            Object::Dictionary(dictionary! {
                "Type" => "Pages","Kids" => vec![page.into()], "Count" => 1
            }),
        );
        let root = pdf.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
        pdf.trailer.set("Root", root);
        let mut bytes = Vec::new();
        pdf.save_to(&mut bytes).unwrap();
        let result = extract(&file("sample.pdf", &bytes), &bytes);
        if sample.is_empty() {
            assert!(result.unwrap_err().to_string().contains("OCR"));
        } else {
            let text = result.unwrap();
            assert!(text.contains("Page 1") && text.contains(sample));
        }
    }
}
