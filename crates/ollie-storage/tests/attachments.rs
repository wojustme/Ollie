use ollie_core::attachments::{validate_limits, MAX_FILE_BYTES};
use ollie_storage::OllieStore;
use std::fs;

#[test]
fn clipboard_and_disk_files_share_blobs_but_keep_independent_receipts() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("blobs");
    let store = OllieStore::open_in_memory().unwrap();
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    let paste = store
        .stage_attachment_bytes(&root, "剪贴板 1.PNG", png)
        .unwrap();
    assert_eq!(paste.name, "剪贴板 1.PNG");
    assert_eq!(paste.mime_type, "image/png");
    assert_eq!(fs::read(&paste.path).unwrap(), png);
    let source = tmp.path().join("other.png");
    fs::write(&source, png).unwrap();
    let picked = store.stage_attachment_blob(&root, &source).unwrap();
    assert_eq!(picked.path, paste.path);
    assert_ne!(picked.attachment_id, paste.attachment_id);
    store
        .validate_staged_attachments(&root, &[paste, picked])
        .unwrap();
}

#[test]
fn clipboard_rejects_paths_mismatched_media_and_oversize_before_writing() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("blobs");
    let store = OllieStore::open_in_memory().unwrap();
    for name in [
        "",
        "  ",
        ".",
        "..",
        "../file.txt",
        r"..\file.txt",
        "C:file.txt",
        "a\nb",
        "a\0b",
    ] {
        assert!(store.stage_attachment_bytes(&root, name, b"text").is_err());
    }
    assert!(store
        .stage_attachment_bytes(&root, "image.png", b"not an image")
        .is_err());
    let oversized = vec![0; MAX_FILE_BYTES as usize + 1];
    assert!(store
        .stage_attachment_bytes(&root, "oversized.bin", &oversized)
        .is_err());
    assert!(!root.exists());
}

#[test]
fn upload_receipt_cannot_redirect_file_reads_or_forge_metadata() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("blobs");
    let source = tmp.path().join("中文.TXT");
    fs::write(&source, "hello").unwrap();
    let store = OllieStore::open_in_memory().unwrap();
    let a = store.stage_attachment_blob(&root, &source).unwrap();
    assert_eq!(a.mime_type, "text/plain");
    let check = |file| store.validate_staged_attachments(&root, &[file]);
    check(a.clone()).unwrap();
    let mut fake = a.clone();
    fake.path = source.display().to_string();
    assert!(check(fake).is_err());
    let mut fake = a.clone();
    fake.attachment_id = "unregistered".into();
    assert!(check(fake).is_err());
    let mut fake = a.clone();
    fake.name = "replacement".into();
    assert!(check(fake).is_err());
    let mut fake = a.clone();
    fake.size_bytes += 1;
    assert!(check(fake).is_err());
    let mut fake = a.clone();
    fake.mime_type = "image/png".into();
    assert!(check(fake).is_err());
    fs::write(&a.path, "other").unwrap();
    assert!(check(a).is_err());
    assert!(store.stage_attachment_blob(&root, &source).is_err());
}

#[test]
fn attachment_size_type_and_count_are_bounded_before_dispatch() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("blobs");
    let store = OllieStore::open_in_memory().unwrap();
    let file = tmp.path().join("recording.wav");
    fs::write(&file, "not a wav").unwrap();
    assert!(store.stage_attachment_blob(&root, &file).is_err());
    fs::write(&file, b"RIFF\0\0\0\0WAVE").unwrap();
    let mut a = store.stage_attachment_blob(&root, &file).unwrap();
    assert_eq!(a.mime_type, "audio/wav");
    assert!(validate_limits(&vec![a.clone(); 9]).is_err());
    a.size_bytes = MAX_FILE_BYTES;
    assert!(validate_limits(&[a.clone(), a]).is_err());
    fs::File::create(&file)
        .unwrap()
        .set_len(MAX_FILE_BYTES + 1)
        .unwrap();
    assert!(store.stage_attachment_blob(&root, &file).is_err());
}

#[cfg(unix)]
#[test]
fn symlink_replacement_cannot_escape_the_blob_root() {
    use std::{os::unix::fs::symlink, path::Path};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("blobs");
    let store = OllieStore::open_in_memory().unwrap();
    let file = tmp.path().join("original.txt");
    fs::write(&file, "original").unwrap();
    let a = store.stage_attachment_blob(&root, &file).unwrap();
    fs::remove_file(&a.path).unwrap();
    symlink(&file, &a.path).unwrap();
    assert!(store
        .validate_staged_attachments(&root, std::slice::from_ref(&a))
        .is_err());
    assert!(store.stage_attachment_blob(&root, &file).is_err());
    let bucket = Path::new(&a.path).parent().unwrap();
    let elsewhere = tmp.path().join("outside");
    fs::rename(bucket, &elsewhere).unwrap();
    symlink(elsewhere, bucket).unwrap();
    assert!(store.stage_attachment_blob(&root, &file).is_err());
}
