//! Stdin must keep draining independently from stdout, even when a user gate
//! stalls a turn. Do not await queue space on the task serving CLI requests.
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const STDIN_CAPACITY: usize = 32;
pub(super) const STDOUT_CAPACITY: usize = 256;

pub(super) fn spawn_writer(
    mut stdin: ChildStdin,
    interactive: bool,
) -> (mpsc::Sender<String>, JoinHandle<()>) {
    let (tx, mut rx) = mpsc::channel::<String>(STDIN_CAPACITY);
    let writer = tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err()
                || stdin.write_all(b"\n").await.is_err()
                || stdin.flush().await.is_err()
                || !interactive
            {
                break;
            }
        }
    });
    (tx, writer)
}

pub(super) fn enqueue(writer: &mpsc::Sender<String>, line: String) -> Result<(), String> {
    writer.try_send(line).map_err(|err| match err {
        mpsc::error::TrySendError::Full(_) => "CLI stdin queue full".into(),
        mpsc::error::TrySendError::Closed(_) => "CLI stdin closed".into(),
    })
}
