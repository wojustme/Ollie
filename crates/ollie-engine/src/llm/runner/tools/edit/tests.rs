use super::*;
use std::fs;

fn request(name: &str, args: Value) -> Call {
    Call {
        name: name.into(),
        arguments: args.to_string(),
        ..Default::default()
    }
}

fn apply(edit: Edit) -> String {
    edit.apply(&CancellationToken::new()).unwrap()
}

fn change(path: &str) -> Call {
    request(
        "ollie_tool_edit_file",
        json!({"path":path, "oldText":"one", "newText":"two"}),
    )
}

#[test]
fn exact_preview_before_approval_and_receipt_after_apply() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let path = "src/代码 example.rs";
    let file = root.join(path);
    fs::create_dir(root.join("src")).unwrap();

    let create = request(
        "ollie_tool_create_file",
        json!({"path":path,"content":"// 用户改动\r\none\r\n尾"}),
    );
    let edit = prepare(root, &create).unwrap();
    assert_eq!(edit.path(), path);
    assert!(!file.exists());
    assert!(edit
        .diff()
        .contains("--- /dev/null\n+++ b/src/代码 example.rs\n@@ -0,0 +1,3 @@"));
    assert!(edit.diff().contains("+尾\n\\ No newline at end of file"));
    assert_eq!(apply(edit), format!("Created {path}"));
    assert!(prepare(root, &create).is_err());

    let edit = prepare(root, &change(path)).unwrap();
    assert!(edit.diff().contains(" // 用户改动\r\n-one\r\n+two\r\n 尾"));
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "// 用户改动\r\none\r\n尾"
    );
    assert_eq!(apply(edit), format!("Edited {path}"));
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        "// 用户改动\r\ntwo\r\n尾"
    );

    let edit = prepare(root, &request("ollie_tool_delete_file", json!({"path":path}))).unwrap();
    assert!(edit.diff().contains("+++ /dev/null\n@@ -1,3 +0,0 @@"));
    assert!(file.exists());
    assert_eq!(apply(edit), format!("Deleted {path}"));
    assert_eq!(fs::read_dir(root.join("src")).unwrap().count(), 0);
}

#[test]
fn preview_has_one_bounded_context_hunk_and_preserves_line_endings() {
    let a = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    let b = a.replace("5\n", "⑤\n⑥\n");
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("x");
    fs::write(&file, a).unwrap();
    let source = original(tmp.path(), "x").unwrap();
    let diff = patch("x", Some(&source), Some(&b));
    assert!(diff.ends_with("@@ -2,7 +2,8 @@\n 2\n 3\n 4\n-5\n+⑤\n+⑥\n 6\n 7\n 8\n"));
    assert_eq!(replace_once("", "", "中").unwrap(), "中");
    assert_eq!(
        patch("x", None, Some("")),
        "diff --git a/x b/x\nnew file mode 100644\n"
    );
    for (original, old, new) in [
        ("aaa", "aa", "x"),
        ("aba", "a", "x"),
        ("abc", "", "x"),
        ("abc", "x", "z"),
        ("abc", "a", "a"),
    ] {
        assert!(replace_once(original, old, new).is_err());
    }
}

#[test]
fn revalidates_files_and_cancellation_without_losing_local_edits() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let file = root.join("note");
    let create = request("ollie_tool_create_file", json!({"path":"note","content":"agent"}));
    let pending = prepare(root, &create).unwrap();
    fs::write(&file, "one").unwrap();
    assert!(pending.apply(&CancellationToken::new()).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "one");

    let edit = prepare(root, &change("note")).unwrap();
    let delete = prepare(root, &request("ollie_tool_delete_file", json!({"path":"note"}))).unwrap();
    fs::write(&file, "fix").unwrap();
    for action in [edit, delete] {
        assert_eq!(
            action.apply(&CancellationToken::new()).unwrap_err(),
            CHANGED
        );
    }
    let cancel = CancellationToken::new();
    let del = prepare(root, &request("ollie_tool_delete_file", json!({"path":"note"}))).unwrap();
    cancel.cancel();
    assert_eq!(del.apply(&cancel).unwrap_err(), "Cancelled");
    assert_eq!(fs::read_to_string(&file).unwrap(), "fix");
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);
}

#[test]
fn rejects_hidden_generated_unsafe_or_non_text_input() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    for path in [
        "",
        ".",
        "../x",
        "sub//x",
        "/sub",
        "sub\\x",
        "C:/test",
        ".git/config",
        ".GIT",
        ".env.local",
        ".zshrc",
        ".cargo/config.toml",
        ".gitattributes",
        "id_rsa",
        "secret.pem",
        "credentials.json",
        "nul.TXT",
        "COM1",
        "x. ",
        "target",
        "secrets",
        ".ollie",
        "a\nb",
    ] {
        let create = request("ollie_tool_create_file", json!({"path":path,"content":"ok"}));
        assert!(prepare(root, &create).is_err(), "{path}");
    }
    for args in [
        json!(["note", "abc"]),
        json!({"path":"note","content":"t","extra":true}),
        json!({"path":"note","content":"\u{0}"}),
        json!({"path":"note","content":"\u{202e}abc"}),
    ] {
        assert!(prepare(root, &request("ollie_tool_create_file", args)).is_err());
    }
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    let delete = request("ollie_tool_delete_file", json!({"path":"note"}));
    for bytes in [
        vec![0],
        vec![255],
        vec![b'a'; MAX_FILE + 1],
        vec![b'a'; MAX_DIFF],
    ] {
        fs::write(root.join("note"), &bytes).unwrap();
        assert!(prepare(root, &delete).is_err());
        assert_eq!(fs::read(root.join("note")).unwrap(), bytes);
    }
}

#[cfg(unix)]
#[test]
fn swapped_parents_links_and_fifo_are_rejected_and_permissions_survive() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let outside = tempfile::tempdir().unwrap();
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/x"), "one").unwrap();
    fs::set_permissions(root.join("src/x"), fs::Permissions::from_mode(0o751)).unwrap();
    let new = request("ollie_tool_create_file", json!({"path":"src/new","content":"new"}));
    let pending = prepare(root, &new).unwrap();
    let edit = prepare(root, &change("src/x")).unwrap();
    fs::rename(root.join("src"), root.join("prior")).unwrap();
    symlink(outside.path(), root.join("src")).unwrap();
    fs::write(outside.path().join("x"), "one").unwrap();
    assert!(prepare(root, &new).is_err());
    assert!(edit.apply(&CancellationToken::new()).is_err());
    assert!(pending.apply(&CancellationToken::new()).is_err());
    assert!(!outside.path().join("new").exists());
    assert!(!root.join("prior/new").exists());
    assert_eq!(fs::read_to_string(outside.path().join("x")).unwrap(), "one");

    let file = root.join("prior/x");
    symlink(&file, root.join("link")).unwrap();
    assert!(prepare(root, &change("link")).is_err());
    fs::hard_link(&file, root.join("hard")).unwrap();
    assert!(prepare(root, &change("hard")).is_err());
    assert!(prepare(root, &change("prior/x")).is_err());
    fs::remove_file(root.join("hard")).unwrap();
    apply(prepare(root, &change("prior/x")).unwrap());
    assert_eq!(
        fs::metadata(file).unwrap().permissions().mode() & 0o777,
        0o751
    );

    let dir = pin_directory(root, "").unwrap();
    rustix::fs::mkfifoat(dir.handle(), "pipe", rustix::fs::Mode::RUSR).unwrap();
    assert!(prepare(root, &change("pipe")).is_err());
}
