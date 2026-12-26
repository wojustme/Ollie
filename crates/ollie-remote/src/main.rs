//! One invocation handles one SSH request. Only the framed protocol goes to stdout.
mod proxy;
mod turns;
mod workspace;

use ollie_agents::{
    build_sanitized_env, builtin_manifest, current_host_env, resolve_executable,
    spawn_probe_process,
};
use ollie_remote::{read_frame, write_frame, Probe, Request, Response};
use std::{env, io, time::Duration};
use tokio::io::{BufReader, Stdin, Stdout};
use tokio::time::timeout;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Input = BufReader<Stdin>;
const GIT_TIMEOUT: Duration = Duration::from_secs(50);

struct Output {
    stream: Stdout,
    broken: bool,
    redactor: Option<proxy::Redactor>,
}

impl Output {
    async fn send(&mut self, message: Response) -> io::Result<()> {
        if self.broken {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let message = match &self.redactor {
            Some(redactor) => redactor.scrub(message)?,
            None => message,
        };
        // A timed-out write may have sent a partial line. Do not append
        // another frame to it. Reconnection can still fetch the receipt.
        let result = timeout(
            Duration::from_secs(30),
            write_frame(&mut self.stream, &message),
        )
        .await
        .unwrap_or_else(|_| Err(io::ErrorKind::TimedOut.into()));
        self.broken = matches!(&result, Err(err) if err.kind() != io::ErrorKind::InvalidData);
        result
    }
}

async fn codex_probe() -> Option<(String, bool)> {
    let manifest = builtin_manifest("codex")?;
    let env = build_sanitized_env(&manifest, &current_host_env(), None, None, None);
    let binary = resolve_executable("codex", &env, None).ok()?;
    let child = spawn_probe_process(&binary, &["--version"], &env).ok()?;
    let out = timeout(Duration::from_secs(5), child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let version = String::from_utf8(out.stdout)
        .ok()?
        .lines()
        .next()?
        .trim()
        .chars()
        .take(100)
        .collect();
    // Status output may identify the user's account. Only forward the exit status.
    let logged_in = match spawn_probe_process(&binary, &["login", "status"], &env) {
        Ok(child) => {
            matches!(timeout(Duration::from_secs(8), child.wait_with_output()).await, Ok(Ok(out)) if out.status.success())
        }
        Err(_) => false,
    };
    Some((version, logged_in))
}

async fn probe() -> Result<Probe> {
    let (git, codex) = tokio::join!(ollie_workspace::git_version(), codex_probe());
    Ok(Probe {
        home: workspace::home()?
            .to_str()
            .ok_or("Non-UTF8 home directory")?
            .to_owned(),
        git_version: git.ok(),
        codex_logged_in: matches!(codex, Some((_, true))),
        codex_version: codex.map(|(version, _)| version),
        os: env::consts::OS.to_owned(),
        arch: env::consts::ARCH.to_owned(),
    })
}

async fn dispatch(input: &mut Input, output: &mut Output) -> Result<Response> {
    let request = timeout(Duration::from_secs(30), read_frame(input)).await??;
    Ok(match request {
        Request::BeginStream | Request::BeginProxiedStream(_) => {
            let proxy = if let Request::BeginProxiedStream(p) = request {
                proxy::validate(&p)?;
                Some(p)
            } else {
                None
            };
            output.send(Response::Ready).await?;
            let Request::Run(run) = timeout(Duration::from_secs(60), read_frame(input)).await??
            else {
                return Err("Expected a Codex run after opening the stream".into());
            };
            Response::Finished(turns::execute(*run, input, output, proxy).await?)
        }
        Request::Probe => Response::Probe(probe().await?),
        Request::List { path } => Response::Directories(workspace::list(&path)?),
        Request::Inspect { path } => {
            Response::Repository(timeout(GIT_TIMEOUT, workspace::inspect(&path)).await??)
        }
        Request::Prepare { workspace, seq } => {
            Response::Prepared(timeout(GIT_TIMEOUT, workspace::prepare(workspace, seq)).await??)
        }
        Request::Run(run) => Response::Finished(turns::execute(*run, input, output, None).await?),
        Request::Diff {
            workspace,
            turn_seq,
            view,
        } => {
            Response::Diff(timeout(GIT_TIMEOUT, workspace::diff(workspace, turn_seq, view)).await??)
        }
        Request::Status { turn_id } => Response::Status(turns::status(&turn_id)?),
    })
}

async fn serve() -> io::Result<()> {
    let mut stdin = BufReader::new(tokio::io::stdin());
    let mut stdout = Output {
        stream: tokio::io::stdout(),
        broken: false,
        redactor: None,
    };
    let response = dispatch(&mut stdin, &mut stdout)
        .await
        .unwrap_or_else(|err| Response::Error(err.to_string().chars().take(2048).collect()));
    match stdout.send(response).await {
        Err(err) if err.kind() == io::ErrorKind::InvalidData => {
            stdout
                .send(Response::Error(
                    "SSH response exceeded the frame limit".into(),
                ))
                .await
        }
        res => res,
    }
}

fn main() -> io::Result<()> {
    if env::args().nth(1).as_deref() != Some("stdio") {
        eprintln!("usage: ollie-remote stdio");
        std::process::exit(2);
    }
    // Don't expose a forwarded agent socket to the Codex subprocess.
    env::remove_var("SSH_AUTH_SOCK");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(serve());
    // The CLI has already been reaped and stdout flushed. A blocking stdin read
    // used by Tokio may still be waiting for EOF from SSH. Do not wait for it.
    runtime.shutdown_background();
    result
}
