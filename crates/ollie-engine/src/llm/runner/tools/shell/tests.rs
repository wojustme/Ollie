use super::*;
use std::fs;

fn call(args: Value) -> Call {
    Call {
        id: "example".into(),
        name: "ollie_tool_run_command".into(),
        arguments: args.to_string(),
    }
}

#[test]
fn validates_arguments_and_directories_before_requesting_permission() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::write(root.join("not-a-dir"), "text").unwrap();
    fs::create_dir(root.join(".env")).unwrap();
    for args in [
        json!(["pwd"]),
        json!({"command":"  "}),
        json!({"command":"exit\u{0}1"}),
        json!({"command":"exit\u{202e}1"}),
        json!({"command":"x".repeat(MAX_COMMAND + 1)}),
        json!({"command":"pwd","timeoutMs":0}),
        json!({"command":"pwd","timeoutMs":MAX_TIMEOUT+1}),
        json!({"command":"pwd","env":{}}),
        json!({"command":"pwd","cwd":null}),
    ] {
        assert!(prepare(root, &call(args)).is_err());
    }
    for cwd in [
        "../other",
        "/any",
        "C:\\outside",
        "missing",
        "not-a-dir",
        ".env",
    ] {
        assert!(prepare(root, &call(json!({"command":"pwd","cwd":cwd}))).is_err());
    }
    let shell = prepare(root, &call(json!({"command":"pwd"}))).unwrap();
    assert_eq!(shell.command(), "pwd");
    assert_eq!(shell.cwd(), ".");
    assert_eq!(shell.timeout_ms(), DEFAULT_TIMEOUT);
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_symlinks_and_rechecks_directory_identity_after_approval() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let child = root.join("child");
    fs::create_dir(&child).unwrap();
    let args = call(json!({"command":"echo changed > out","cwd":"child"}));
    let shell = prepare(root, &args).unwrap();
    fs::rename(&child, root.join("original")).unwrap();
    fs::create_dir(&child).unwrap();
    assert!(shell.run(&CancellationToken::new()).await.is_err());
    assert!(!child.join("out").exists());

    let shell = prepare(root, &args).unwrap();
    fs::remove_dir(&child).unwrap();
    symlink(root.join("original"), &child).unwrap();
    assert!(shell.run(&CancellationToken::new()).await.is_err());
    assert!(prepare(root, &args).is_err());
    assert!(!child.join("out").exists());
}

#[tokio::test]
async fn command_uses_approved_directory_and_reports_both_streams_and_exit_code() {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = "space and 中文";
    let root = tmp.path();
    fs::create_dir(root.join(cwd)).unwrap();
    #[cfg(unix)]
    let command =
        "printf '你好' > result; printf 'stdout value'; printf 'stderr value' >&2; exit 7";
    #[cfg(windows)]
    let command = "[IO.File]::WriteAllText('result','你好'); Write-Output 'stdout value'; [Console]::Error.WriteLine('stderr value'); exit 7";
    let shell = prepare(root, &call(json!({"command":command,"cwd":cwd}))).unwrap();
    let (output, success) = shell.run(&CancellationToken::new()).await.unwrap();
    assert!(!success);
    assert!(output.starts_with("Exit code: 7"), "{output}");
    assert!(output.contains("stdout value") && output.contains("stderr value"));
    assert_eq!(
        fs::read_to_string(root.join(cwd).join("result")).unwrap(),
        "你好"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn powershell_waits_for_submission_and_preserves_multiline_unicode_input() {
    let tmp = tempfile::tempdir().unwrap();
    let command = r#"
$message = '你好 "quoted"'
[IO.File]::WriteAllText('submitted', $message)
Write-Output $message
exit 7
"#;
    let shell = prepare(tmp.path(), &call(json!({"command":command}))).unwrap();
    let dir = pin_directory(tmp.path(), "").unwrap();
    let (mut child, group) = windows::spawn(&shell, dir).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(child.try_wait().unwrap().is_none());
    assert!(!tmp.path().join("submitted").exists());

    windows::submit(&mut child, shell.command()).await.unwrap();
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .expect("PowerShell must receive the payload and EOF without hanging")
        .unwrap();
    drop(group);
    assert_eq!(output.status.code(), Some(7));
    assert!(String::from_utf8_lossy(&output.stdout).contains("你好 \"quoted\""));
    assert_eq!(
        fs::read_to_string(tmp.path().join("submitted")).unwrap(),
        "你好 \"quoted\""
    );
}

#[cfg(windows)]
#[test]
fn windows_command_preserves_module_cache_without_inheriting_startup_overrides() {
    let cmd = command(Path::new("powershell.exe"));
    let cache = cmd
        .as_std()
        .get_envs()
        .find(|(key, _)| *key == "PSModuleAnalysisCachePath")
        .and_then(|(_, value)| value);
    assert_eq!(
        cache,
        std::env::var_os("PSModuleAnalysisCachePath").as_deref()
    );
    for key in [
        "PSModulePath",
        "PSExecutionPolicyPreference",
        "OPENAI_API_KEY",
        "OLLIE_UNRELATED_SECRET",
    ] {
        assert!(cmd.as_std().get_envs().all(|(name, _)| name != key));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn preserves_home_and_user_while_clearing_unrelated_parent_env() {
    let tmp = tempfile::tempdir().unwrap();
    let expected_home = std::env::var("HOME").unwrap_or_default();
    let command = "printf 'HOME=%s\\nSECRET=%s\\n' \"${HOME:-}\" \"${OLLIE_UNRELATED_SECRET:-}\"";
    let shell = prepare(tmp.path(), &call(json!({"command":command}))).unwrap();
    let (output, success) = shell.run(&CancellationToken::new()).await.unwrap();
    assert!(success, "{output}");
    assert!(
        output.contains(&format!("HOME={expected_home}")),
        "expected HOME to be preserved: {output}"
    );
    assert!(output.contains("SECRET=\n"), "{output}");
}

#[cfg(unix)]
#[tokio::test]
async fn drains_both_streams_and_keeps_first_and_last_lines() {
    let tmp = tempfile::tempdir().unwrap();
    let command = "printf 'begin fruits'; printf 'begin nuts' >&2; printf '%200000s' '' ; printf '%200000s' '' >&2; printf 'end fruits'; printf 'end nuts' >&2";
    let shell = prepare(tmp.path(), &call(json!({"command":command}))).unwrap();
    let (output, success) = shell.run(&CancellationToken::new()).await.unwrap();
    assert!(success);
    assert!(output.len() <= MAX_RESULT);
    assert_eq!(output.matches(TRUNCATED).count(), 2);
    for text in ["begin fruits", "begin nuts", "end fruits", "end nuts"] {
        assert!(output.contains(text));
    }
}

#[tokio::test]
async fn timeout_and_pre_cancelled_commands_are_not_successful() {
    let tmp = tempfile::tempdir().unwrap();
    let command = if cfg!(windows) {
        "Start-Sleep -Seconds 5"
    } else {
        "/bin/sleep 5"
    };
    let args = call(json!({"command":command,"timeoutMs":60}));
    let shell = prepare(tmp.path(), &args).unwrap();
    let (output, success) = shell.run(&CancellationToken::new()).await.unwrap();
    assert!(!success);
    assert!(output.starts_with("Timed out after 60 ms."), "{output}");

    let cancel = CancellationToken::new();
    cancel.cancel();
    let shell = prepare(tmp.path(), &args).unwrap();
    assert_eq!(shell.run(&cancel).await.unwrap_err(), CANCELLED);
}

#[cfg(unix)]
#[tokio::test]
async fn stopping_or_dropping_a_turn_kills_the_child_process_group() {
    for drop_turn in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        // Wait for the test to release the child *after* cancellation. A busy
        // executor can otherwise miss the entire sleep before cancelling.
        let command = "(: > started; n=0; while [ ! -e released ] && [ $n -lt 250 ]; do /bin/sleep 0.02; n=$((n+1)); done; : > leaked) & wait";
        let shell = prepare(root, &call(json!({"command":command}))).unwrap();
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        let task = tokio::spawn(async move { shell.run(&token).await });
        tokio::time::timeout(Duration::from_secs(3), async {
            while !root.join("started").exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        if drop_turn {
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        } else {
            cancel.cancel();
            assert_eq!(task.await.unwrap().unwrap_err(), CANCELLED);
        }
        std::fs::write(root.join("released"), "").unwrap();
        tokio::time::sleep(Duration::from_millis(480)).await;
        assert!(!root.join("leaked").exists());
    }
}
