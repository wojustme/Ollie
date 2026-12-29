use super::{invalid, too_large, OllieResult, LIMIT, TRUNCATED};
use calamine::{
    Data, DataRef, Reader, Sheet, SheetType, SheetVisible, Xls, XlsOptions, Xlsx,
    XlsxFormulaMetadata,
};
use quick_xml::{escape::resolve_xml_entity, events::Event};
use std::{
    fmt::Write,
    io::{self, Cursor, Read},
};
use zip::ZipArchive;

const MAX_INFLATED: u64 = 16 * 1024 * 1024;
const MAX_CELLS: usize = 200_000;

// Check actual expanded lengths before giving a workbook to the XML parser.
// A forged ZIP size or a set of overlapping entries must not bypass the cap.
// No entry is ever extracted to a filesystem path.
fn package(bytes: &[u8]) -> OllieResult<ZipArchive<Cursor<&[u8]>>> {
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err(invalid(()));
    }
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(invalid)?;
    if zip.len() > 2048 || zip.has_overlapping_entries().map_err(invalid)? {
        return Err(too_large());
    }
    let mut remaining = MAX_INFLATED;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(invalid)?;
        if entry.enclosed_name().is_none() || entry.is_symlink() || entry.encrypted() {
            return Err(invalid(()));
        }
        let expected = entry.size();
        if expected > remaining {
            return Err(too_large());
        }
        let actual = io::copy(&mut entry.take(remaining + 1), &mut io::sink()).map_err(invalid)?;
        if actual > remaining || actual != expected {
            return Err(too_large());
        }
        remaining -= actual;
    }
    Ok(zip)
}

pub(super) fn docx(bytes: &[u8]) -> OllieResult<String> {
    let mut zip = package(bytes)?;
    let mut xml = String::new();
    zip.by_name("word/document.xml")
        .map_err(invalid)?
        .take(MAX_INFLATED + 1)
        .read_to_string(&mut xml)
        .map_err(invalid)?;
    let mut reader = quick_xml::Reader::from_str(&xml);
    let mut text = String::new();
    let mut depth = 0;
    let mut in_text = false;
    // Only Word text runs in the main body. Ignore comments, author
    // metadata, embedded packages, field instructions and relationship URLs.
    loop {
        match reader.read_event().map_err(invalid)? {
            Event::Start(tag) => {
                let name = tag.local_name();
                if depth == 0 && name.as_ref() != "document" {
                    return Err(invalid(()));
                }
                depth += 1;
                if depth > 128 {
                    return Err(too_large());
                }
                in_text = name.as_ref() == "t";
            }
            Event::End(tag) => {
                depth -= 1;
                in_text = false;
                match tag.local_name().as_ref() {
                    "p" | "tr" => text.push('\n'),
                    "tc" => {
                        if text.ends_with('\n') {
                            text.pop();
                        }
                        text.push('\t');
                    }
                    _ => {}
                }
            }
            Event::Empty(tag) => match tag.local_name().as_ref() {
                "tab" => text.push('\t'),
                "br" | "cr" => text.push('\n'),
                _ => {}
            },
            Event::Text(content) if in_text => text.push_str(&content),
            Event::CData(content) if in_text => text.push_str(&content),
            Event::GeneralRef(entity) if in_text => {
                if let Some(ch) = entity.resolve_char_ref().map_err(invalid)? {
                    text.push(ch);
                } else {
                    text.push_str(resolve_xml_entity(&entity).ok_or_else(|| invalid(()))?);
                }
            }
            Event::DocType(_) => return Err(invalid(())),
            Event::Eof if depth == 0 => break,
            Event::Eof => return Err(invalid(())),
            _ => {}
        }
    }
    Ok(text)
}

fn visible(sheets: &[Sheet]) -> OllieResult<Vec<String>> {
    if sheets.len() > 128 {
        return Err(too_large());
    }
    Ok(sheets
        .iter()
        .filter(|sheet| sheet.visible == SheetVisible::Visible && sheet.typ == SheetType::WorkSheet)
        .map(|s| s.name.clone())
        .collect())
}

// Emit absolute row/column addresses, preserving gaps in sparse worksheets
// without allocating a rectangle from attacker-controlled sheet dimensions.
fn cell(out: &mut String, name: &str, first: &mut bool, row: u32, col: u32, value: &Data) -> bool {
    if matches!(value, Data::Empty) {
        return false;
    }
    if *first {
        writeln!(out, "[Sheet {name}]").unwrap();
        *first = false;
    }
    writeln!(
        out,
        "R{}C{} {value}",
        u64::from(row) + 1,
        u64::from(col) + 1
    )
    .unwrap();
    if out.len() >= LIMIT {
        out.push_str(TRUNCATED);
        return true;
    }
    false
}

pub(super) fn xlsx(bytes: &[u8]) -> OllieResult<String> {
    package(bytes)?;
    let mut book = Xlsx::new(Cursor::new(bytes)).map_err(invalid)?;
    let mut text = String::new();
    let mut cells = 0;
    for name in visible(book.sheets_metadata())? {
        let mut rows = book.worksheet_cells_reader(&name).map_err(invalid)?;
        let mut first = true;
        while let Some(record) = rows.next_cell_with_formula_metadata().map_err(invalid)? {
            cells += 1;
            if cells > MAX_CELLS {
                return Err(too_large());
            }
            // Read cached results. A missing cache may still have a useful
            // formula, which is quoted as text and never evaluated locally.
            let data = match (record.value, record.formula) {
                (
                    DataRef::Empty,
                    Some(
                        XlsxFormulaMetadata::Normal { formula }
                        | XlsxFormulaMetadata::Shared { formula, .. },
                    ),
                ) => Data::String(format!("={formula}")),
                (v, _) => Data::from(v),
            };
            if cell(
                &mut text,
                &name,
                &mut first,
                record.pos.0,
                record.pos.1,
                &data,
            ) {
                return Ok(text);
            }
        }
    }
    Ok(text)
}

pub(super) fn xls(bytes: &[u8]) -> OllieResult<String> {
    let mut opts = XlsOptions::default();
    opts.max_cells = MAX_CELLS;
    let mut book = Xls::new_with_options(Cursor::new(bytes), opts).map_err(invalid)?;
    let mut text = String::new();
    for name in visible(book.sheets_metadata())? {
        let mut first = true;
        let sheet = book.worksheet_range(&name).map_err(invalid)?;
        let (r, c) = sheet.start().unwrap_or_default();
        for (row, col, value) in sheet.used_cells() {
            if cell(
                &mut text,
                &name,
                &mut first,
                r + row as u32,
                c + col as u32,
                value,
            ) {
                return Ok(text);
            }
        }
    }
    Ok(text)
}
