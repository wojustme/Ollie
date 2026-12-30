//! Unified multicall runtime for `ollie-agent` (standalone CLI/REPL + desktop SSH remote helper)
//! and its backward-compatible hardlink alias `ollie-remote`.
#[path = "agent_session.rs"]
mod agent_session;
#[path = "proxy.rs"]
mod proxy;
#[path = "turns.rs"]
mod turns;
#[path = "uploads.rs"]
mod uploads;
#[path = "workspace.rs"]
mod workspace;

use crate::{read_frame, write_frame, Probe, Request, Response, PROTOCOL_VERSION};
use ollie_agents::{
    build_sanitized_env, builtin_manifest, current_host_env, run_doctor, spawn_probe_process,
};
use std::{env, io, path::Path, time::Duration};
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

async fn codex_logged_in(binary: &str) -> bool {
    let Some(manifest) = builtin_manifest("codex") else {
        return false;
    };
    let env = build_sanitized_env(&manifest, &current_host_env(), None, None, None);
    match spawn_probe_process(binary.as_ref(), &["login", "status"], &env) {
        Ok(child) => {
            matches!(timeout(Duration::from_secs(8), child.wait_with_output()).await, Ok(Ok(out)) if out.status.success())
        }
        Err(_) => false,
    }
}

async fn probe() -> Result<Probe> {
    let (git, installed) = tokio::join!(ollie_workspace::git_version(), run_doctor(&[]));
    let codex = installed
        .iter()
        .find(|a| a.agent_id == "codex" && a.installed);
    let codex_logged_in = match codex.and_then(|a| a.binary_path.as_deref()) {
        Some(path) => codex_logged_in(path).await,
        None => false,
    };
    let agent_ids = installed
        .iter()
        .filter(|a| a.installed && (a.agent_id != "codex" || codex_logged_in))
        .map(|a| a.agent_id.clone())
        .collect();
    Ok(Probe {
        agent_ids,
        home: workspace::home()?
            .to_str()
            .ok_or("Non-UTF8 home directory")?
            .to_owned(),
        git_version: git.ok(),
        codex_logged_in,
        codex_version: codex.and_then(|a| a.version.clone()),
        os: env::consts::OS.to_owned(),
        arch: env::consts::ARCH.to_owned(),
        ollie_agent_version: ollie_agent::AGENT_VERSION.to_owned(),
        protocol_version: PROTOCOL_VERSION,
    })
}

async fn dispatch(input: &mut Input, output: &mut Output) -> Result<Option<Response>> {
    let request = timeout(Duration::from_secs(30), read_frame(input)).await??;
    Ok(Some(match request {
        Request::BeginAgentSession(init) => {
            agent_session::run(*init, input, output).await?;
            return Ok(None);
        }
        Request::BeginStream | Request::BeginProxiedStream(_) => {
            let proxy = if let Request::BeginProxiedStream(p) = request {
                proxy::validate(&p)?;
                Some(p)
            } else {
                None
            };
            output.send(Response::Ready).await?;
            let mut uploads = uploads::Uploads::default();
            let run = loop {
                match timeout(Duration::from_secs(60), read_frame(input)).await?? {
                    Request::Upload { name, digest, data } => {
                        uploads.stage(name, digest, data)?;
                        output.send(Response::Ready).await?;
                    }
                    Request::Run(run) => break run,
                    _ => return Err("Expected an attachment or agent run".into()),
                }
            };
            Response::Finished(turns::execute(*run, input, output, proxy, uploads).await?)
        }
        Request::Probe => Response::Probe(probe().await?),
        Request::List { path } => Response::Directories(workspace::list(&path)?),
        Request::Inspect { path } => {
            Response::Repository(timeout(GIT_TIMEOUT, workspace::inspect(&path)).await??)
        }
        Request::Prepare { workspace, seq } => {
            Response::Prepared(timeout(GIT_TIMEOUT, workspace::prepare(workspace, seq)).await??)
        }
        Request::Upload { .. } => return Err("Upload requires a private turn stream".into()),
        Request::Run(run) => Response::Finished(
            turns::execute(*run, input, output, None, uploads::Uploads::default()).await?,
        ),
        Request::Diff {
            workspace,
            turn_seq,
            view,
        } => {
            Response::Diff(timeout(GIT_TIMEOUT, workspace::diff(workspace, turn_seq, view)).await??)
        }
        Request::Worktree { workspace, action } => {
            Response::Worktree(timeout(GIT_TIMEOUT, workspace::operate(workspace, action)).await??)
        }
        Request::Status { turn_id } => Response::Status(turns::status(&turn_id)?),
    }))
}

async fn serve() -> io::Result<()> {
    let mut stdin = BufReader::new(tokio::io::stdin());
    let mut stdout = Output {
        stream: tokio::io::stdout(),
        broken: false,
        redactor: None,
    };
    match dispatch(&mut stdin, &mut stdout).await {
        Ok(Some(response)) => match stdout.send(response).await {
            Err(err) if err.kind() == io::ErrorKind::InvalidData => {
                stdout
                    .send(Response::Error(
                        "SSH response exceeded the frame limit".into(),
                    ))
                    .await
            }
            res => res,
        },
        Ok(None) => Ok(()),
        Err(err) => {
            stdout
                .send(Response::Error(err.to_string().chars().take(2048).collect()))
                .await
        }
    }
}

fn invoked_as_remote_helper(arg0: Option<&str>) -> bool {
    arg0.and_then(|s| Path::new(s).file_name())
        .and_then(|n| n.to_str())
        .is_some_and(|name| name == "ollie-remote" || name == "ollie-remote.exe")
}

pub fn run() -> io::Result<()> {
    let mut iter = env::args();
    let arg0 = iter.next();
    let args: Vec<String> = iter.collect();

    if args
        .first()
        .is_some_and(|a| matches!(a.as_str(), "--version" | "-V"))
        && args.iter().skip(1).all(|a| a == "--json")
    {
        let as_json = args.iter().any(|a| a == "--json");
        println!("{}", ollie_agent::format_version(as_json));
        return Ok(());
    }

    let is_remote_stdio = matches!(
        args.first().map(String::as_str),
        Some("remote-stdio") | Some("stdio")
    );
    if is_remote_stdio {
        env::remove_var("SSH_AUTH_SOCK");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let result = runtime.block_on(serve());
        runtime.shutdown_background();
        return result;
    }

    if invoked_as_remote_helper(arg0.as_deref()) {
        eprintln!("usage: ollie-remote stdio | ollie-remote --version [--json]");
        std::process::exit(2);
    }

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let code = runtime.block_on(ollie_agent::cli::run_cli(args));
    runtime.shutdown_background();
    if code != 0 {
        std::process::exit(code);
    }
    Ok(())
}
