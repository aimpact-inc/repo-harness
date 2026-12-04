use crate::async_bridge::run_blocking;
use crate::contract::{
    check_health, login_shell_command, parse_login_shell_output, parse_serve_handshake,
    HealthCheck, LoginShellParse, ServeHandshake, SUPPORTED_PROTOCOL,
};
use crate::state::{
    runtime, set_global_status, stop_child_process, terminate_if_alive, ActiveChild, HostStatus,
};
use nsh_core::prelude::spawn;
use serde_json::Value;
use std::collections::HashMap;
use std::future::poll_fn;
use std::io::{BufReader, Read};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::task::{Poll, Waker};
use std::time::{Duration, Instant};

const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_millis(10_000);
const SERVE_HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(30_000);
const HEALTH_TIMEOUT: Duration = Duration::from_millis(5_000);
const OUTPUT_TAIL_CHARS: usize = 2_000;
const HANDSHAKE_LINE_MAX_BYTES: usize = 8_192;

const SHELL_REPAIR: &str =
    r#"Check that "$SHELL -ilc true" finishes quickly in Terminal, then reopen the app."#;
const SERVE_REPAIR: &str =
    r#"Run "rh operator serve --port 0" in Terminal to see why it does not start."#;
const UPDATE_REPAIR: &str = r#"Run "rh update", then reopen the app."#;

#[derive(Debug, Clone)]
pub enum StartError {
    Failure(HostStatus),
}

impl StartError {
    fn new(code: &str, next_action: &str, detail: Option<String>) -> Self {
        Self::Failure(HostStatus::error(code, next_action, detail))
    }
}

fn push_tail_chars(buf: &mut String, chunk: &str, max_chars: usize) {
    buf.push_str(chunk);
    let count = buf.chars().count();
    if count > max_chars {
        let drop_chars = count - max_chars;
        if let Some((idx, _)) = buf.char_indices().nth(drop_chars) {
            buf.drain(..idx);
        }
    }
}

fn read_login_shell_env() -> Result<HashMap<String, String>, StartError> {
    let shell = std::env::var("SHELL").unwrap_or_default();
    if shell.is_empty() {
        return Err(StartError::new(
            "login_shell_unset",
            "Set a login shell for this user account, then reopen the app.",
            None,
        ));
    }
    let marker = format!("repo-harness-desktop-env-{}", uuid::Uuid::new_v4());
    let cmd_str = login_shell_command(&marker);

    let mut child = Command::new(&shell)
        .args(["-ilc", &cmd_str])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| {
            StartError::new(
                "login_shell_failed",
                SHELL_REPAIR,
                Some(format!("{shell}: {err}")),
            )
        })?;

    let child_pid = child.id();
    let stdout = child.stdout.take().ok_or_else(|| {
        StartError::new(
            "login_shell_failed",
            SHELL_REPAIR,
            Some(format!("{shell}: failed to open stdout pipe")),
        )
    })?;

    enum ShellEvent {
        Chunk(Vec<u8>),
        Eof,
        Err(String),
    }

    let (tx, rx) = mpsc::channel::<ShellEvent>();
    std::thread::spawn(move || {
        let mut reader = stdout;
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => {
                    let _ = tx.send(ShellEvent::Eof);
                    break;
                }
                Ok(n) => {
                    if tx.send(ShellEvent::Chunk(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = tx.send(ShellEvent::Err(err.to_string()));
                    break;
                }
            }
        }
    });

    let reaped = Arc::new(AtomicBool::new(false));
    let reaped_waiter = Arc::clone(&reaped);
    let mut wait_handle = Some(std::thread::spawn(move || {
        let res = child.wait();
        reaped_waiter.store(true, Ordering::SeqCst);
        res
    }));

    let deadline = Instant::now() + LOGIN_SHELL_TIMEOUT;
    let mut accumulated = Vec::<u8>::new();
    let result = loop {
        let now = Instant::now();
        if now >= deadline {
            if !reaped.load(Ordering::SeqCst) {
                if let Ok(pid) = i32::try_from(child_pid) {
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
            break Err(StartError::new(
                "login_shell_timeout",
                SHELL_REPAIR,
                Some(format!(
                    "{shell} -ilc did not finish within {} ms",
                    LOGIN_SHELL_TIMEOUT.as_millis()
                )),
            ));
        }

        match rx.recv_timeout(deadline - now) {
            Ok(ShellEvent::Chunk(bytes)) => {
                accumulated.extend_from_slice(&bytes);
                let text = String::from_utf8_lossy(&accumulated);
                match parse_login_shell_output(&text, &marker) {
                    LoginShellParse::Complete(env) => {
                        break Ok(env);
                    }
                    LoginShellParse::Invalid(code) => {
                        break Err(StartError::new(code, SHELL_REPAIR, None));
                    }
                    LoginShellParse::Incomplete => {}
                }
            }
            Ok(ShellEvent::Eof) => {
                let text = String::from_utf8_lossy(&accumulated);
                match parse_login_shell_output(&text, &marker) {
                    LoginShellParse::Complete(env) => break Ok(env),
                    LoginShellParse::Invalid(code) => {
                        break Err(StartError::new(code, SHELL_REPAIR, None))
                    }
                    LoginShellParse::Incomplete => {
                        let status_desc = wait_handle
                            .take()
                            .and_then(|h| h.join().ok())
                            .and_then(Result::ok)
                            .map(|s| format_exit_status(&s))
                            .unwrap_or_else(|| "unknown status".to_owned());
                        break Err(StartError::new(
                            "login_shell_marker_missing",
                            SHELL_REPAIR,
                            Some(format!(
                                "{shell} -ilc exited with {status_desc} before printing its environment"
                            )),
                        ));
                    }
                }
            }
            Ok(ShellEvent::Err(msg)) => {
                break Err(StartError::new(
                    "login_shell_failed",
                    SHELL_REPAIR,
                    Some(format!("{shell}: {msg}")),
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                break Err(StartError::new(
                    "login_shell_marker_missing",
                    SHELL_REPAIR,
                    Some(format!("{shell} -ilc closed output before printing its environment")),
                ));
            }
        }
    };

    if result.is_ok() {
        // Ensure child doesn't become a zombie even if an rc background helper holds fd open.
        drop(wait_handle.take());
    }
    result
}

fn format_exit_status(status: &std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return format!("signal {sig}");
        }
    }
    match status.code() {
        Some(code) => format!("code {code}"),
        None => "unknown".to_owned(),
    }
}

struct SpawnedServer {
    session_id: u64,
    pid: u32,
    stdin: Option<ChildStdin>,
    reaped: Arc<AtomicBool>,
    stopping: Arc<AtomicBool>,
    handshake: ServeHandshake,
    version: String,
    exit_shared: Arc<Mutex<(Option<String>, Option<Waker>)>>,
}

fn spawn_and_verify_server(
    session_id: u64,
    env: &HashMap<String, String>,
) -> Result<SpawnedServer, StartError> {
    let mut cmd = Command::new("rh");
    cmd.args(["operator", "serve", "--port", "0", "--exit-on-stdin-close"])
        .env_clear()
        .envs(env.iter())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child: Child = cmd.spawn().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            StartError::new(
                "cli_not_found",
                r#"Install rh so that "rh" runs in Terminal, then reopen the app."#,
                Some("rh is not on the login shell PATH".to_owned()),
            )
        } else {
            StartError::new("serve_start_failed", SERVE_REPAIR, Some(err.to_string()))
        }
    })?;

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or_else(|| {
        StartError::new(
            "serve_start_failed",
            SERVE_REPAIR,
            Some("Failed to attach stdout pipe to rh operator serve".to_owned()),
        )
    })?;
    let stderr = child.stderr.take();

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    if let Some(err_stream) = stderr {
        let stderr_buf = Arc::clone(&stderr_tail);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(err_stream);
            let mut chunk = [0u8; 2048];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let s = String::from_utf8_lossy(&chunk[..n]);
                        let mut guard = stderr_buf.lock().unwrap_or_else(|e| e.into_inner());
                        push_tail_chars(&mut guard, &s, OUTPUT_TAIL_CHARS);
                    }
                }
            }
        });
    }

    let (line_tx, line_rx) = mpsc::channel::<Result<Option<String>, String>>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            match reader.read(&mut byte) {
                Ok(0) => {
                    if line.is_empty() {
                        let _ = line_tx.send(Ok(None));
                    } else {
                        let _ = line_tx.send(Ok(Some(
                            String::from_utf8_lossy(&line).into_owned(),
                        )));
                    }
                    break;
                }
                Ok(_) => {
                    if byte[0] == b'\n' {
                        let _ = line_tx.send(Ok(Some(
                            String::from_utf8_lossy(&line).into_owned(),
                        )));
                        break;
                    }
                    line.push(byte[0]);
                    if line.len() > HANDSHAKE_LINE_MAX_BYTES {
                        let _ = line_tx.send(Err("handshake_too_long".to_owned()));
                        break;
                    }
                }
                Err(err) => {
                    let _ = line_tx.send(Err(err.to_string()));
                    break;
                }
            }
        }
        // Keep draining stdout so `rh` never blocks if it emits anything later.
        let mut sink = [0u8; 1024];
        while matches!(reader.read(&mut sink), Ok(n) if n > 0) {}
    });

    let reaped = Arc::new(AtomicBool::new(false));
    let stopping = Arc::new(AtomicBool::new(false));
    let exit_shared: Arc<Mutex<(Option<String>, Option<Waker>)>> =
        Arc::new(Mutex::new((None, None)));

    let reaped_copy = Arc::clone(&reaped);
    let stderr_copy = Arc::clone(&stderr_tail);
    let exit_copy = Arc::clone(&exit_shared);
    std::thread::spawn(move || {
        let waited = child.wait();
        reaped_copy.store(true, Ordering::SeqCst);
        let status_part = match waited {
            Ok(s) => format_exit_status(&s),
            Err(e) => format!("wait failed: {e}"),
        };
        let err_tail = {
            let guard = stderr_copy.lock().unwrap_or_else(|e| e.into_inner());
            guard.trim().to_owned()
        };
        let detail = if err_tail.is_empty() {
            format!("rh operator serve exited ({status_part})")
        } else {
            format!("rh operator serve exited ({status_part}): {err_tail}")
        };
        let waker = {
            let mut guard = exit_copy.lock().unwrap_or_else(|e| e.into_inner());
            guard.0 = Some(detail);
            guard.1.take()
        };
        if let Some(w) = waker {
            w.wake();
        }
    });

    let terminate_early = |stdin_opt: &mut Option<ChildStdin>| {
        stopping.store(true, Ordering::SeqCst);
        drop(stdin_opt.take());
        terminate_if_alive(pid, &reaped);
    };

    let mut stdin_holder = stdin;
    let first_line = match line_rx.recv_timeout(SERVE_HANDSHAKE_TIMEOUT) {
        Ok(Ok(Some(line))) => line,
        Ok(Ok(None)) => {
            terminate_early(&mut stdin_holder);
            let tail = exit_detail_or_stderr(&exit_shared, &stderr_tail);
            return Err(StartError::new("serve_exited", SERVE_REPAIR, Some(tail)));
        }
        Ok(Err(msg)) => {
            terminate_early(&mut stdin_holder);
            if msg == "handshake_too_long" {
                return Err(StartError::new(
                    "serve_url_invalid",
                    SERVE_REPAIR,
                    Some("First stdout line exceeded maximum handshake length".to_owned()),
                ));
            }
            return Err(StartError::new("serve_start_failed", SERVE_REPAIR, Some(msg)));
        }
        Err(_) => {
            terminate_early(&mut stdin_holder);
            return Err(StartError::new(
                "serve_start_timeout",
                SERVE_REPAIR,
                Some(format!(
                    "rh operator serve did not print its protocol 4 handshake within {} ms",
                    SERVE_HANDSHAKE_TIMEOUT.as_millis()
                )),
            ));
        }
    };

    let Some(handshake) = parse_serve_handshake(&first_line) else {
        terminate_early(&mut stdin_holder);
        let preview: String = first_line.chars().take(OUTPUT_TAIL_CHARS).collect();
        return Err(StartError::new(
            "serve_url_invalid",
            SERVE_REPAIR,
            Some(preview),
        ));
    };

    let version = match verify_health(&handshake.url) {
        Ok(ver) => ver,
        Err(err) => {
            terminate_early(&mut stdin_holder);
            return Err(err);
        }
    };

    Ok(SpawnedServer {
        session_id,
        pid,
        stdin: stdin_holder,
        reaped,
        stopping,
        handshake,
        version,
        exit_shared,
    })
}

fn exit_detail_or_stderr(
    exit_shared: &Arc<Mutex<(Option<String>, Option<Waker>)>>,
    stderr_tail: &Arc<Mutex<String>>,
) -> String {
    if let Some(detail) = exit_shared.lock().unwrap_or_else(|e| e.into_inner()).0.clone() {
        return detail;
    }
    let tail = stderr_tail.lock().unwrap_or_else(|e| e.into_inner()).trim().to_owned();
    if tail.is_empty() {
        "rh operator serve closed stdout unexpectedly".to_owned()
    } else {
        tail
    }
}

fn verify_health(origin: &str) -> Result<String, StartError> {
    let url = format!("{origin}/healthz");
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(HEALTH_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .new_agent();

    let mut res = agent.get(&url).call().map_err(|err| {
        StartError::new(
            "health_unreachable",
            SERVE_REPAIR,
            Some(format!("GET {url}: {err}")),
        )
    })?;

    if res.status().as_u16() != 200 {
        return Err(StartError::new(
            "health_invalid",
            SERVE_REPAIR,
            Some(format!("GET {url} returned HTTP {}", res.status().as_u16())),
        ));
    }

    let body_text = res.body_mut().read_to_string().map_err(|err| {
        StartError::new("health_invalid", SERVE_REPAIR, Some(err.to_string()))
    })?;
    let json: Value = serde_json::from_str(&body_text).map_err(|err| {
        StartError::new("health_invalid", SERVE_REPAIR, Some(err.to_string()))
    })?;

    match check_health(&json) {
        HealthCheck::Supported { version } => Ok(version),
        HealthCheck::ServerOlder { protocol, .. } => Err(StartError::new(
            "protocol_unsupported",
            UPDATE_REPAIR,
            Some(format!(
                "Desktop expects protocol {SUPPORTED_PROTOCOL}; server reported {protocol}"
            )),
        )),
        HealthCheck::ServerNewer { protocol, .. } => Err(StartError::new(
            "protocol_unsupported",
            "Update Repo Harness Desktop so it matches the newer rh CLI.",
            Some(format!(
                "Desktop expects protocol {SUPPORTED_PROTOCOL}; server reported {protocol}"
            )),
        )),
        HealthCheck::Invalid => Err(StartError::new(
            "health_invalid",
            SERVE_REPAIR,
            Some("GET /healthz did not match the repo-harness-operator schema".to_owned()),
        )),
    }
}

pub async fn start_host() -> HostStatus {
    // Stop any previous child before launching a fresh one.
    stop_child_process();

    let (session_id, cached_env) = {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        guard.session_id = guard.session_id.saturating_add(1);
        (guard.session_id, guard.login_env.clone())
    };
    set_global_status(HostStatus::starting());

    let started = run_blocking(move || -> Result<(HashMap<String, String>, SpawnedServer), StartError> {
        let env = match cached_env {
            Some(existing) => existing,
            None => read_login_shell_env()?,
        };
        let spawned = spawn_and_verify_server(session_id, &env)?;
        Ok((env, spawned))
    })
    .await;

    match started {
        Ok((env, spawned)) => {
            let origin = spawned.handshake.url.clone();
            let version = spawned.version.clone();
            let write_token = spawned.handshake.write_token.clone();
            let exit_shared = Arc::clone(&spawned.exit_shared);
            let stopping_flag = Arc::clone(&spawned.stopping);

            let stale = {
                let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
                if guard.session_id != spawned.session_id {
                    Some((spawned.pid, spawned.reaped, spawned.stdin))
                } else {
                    guard.login_env = Some(env);
                    guard.origin = Some(origin.clone());
                    guard.write_token = Some(write_token);
                    guard.child = Some(ActiveChild {
                        id: spawned.session_id,
                        pid: spawned.pid,
                        stdin: spawned.stdin,
                        reaped: spawned.reaped,
                        stopping: spawned.stopping,
                    });
                    None
                }
            };

            if let Some((pid, reaped, stdin)) = stale {
                stopping_flag.store(true, Ordering::SeqCst);
                drop(stdin);
                terminate_if_alive(pid, &reaped);
                let stopped = HostStatus::stopped();
                set_global_status(stopped.clone());
                return stopped;
            }

            let watched_session = spawned.session_id;
            spawn(async move {
                let detail = poll_fn(move |cx| {
                    let mut guard = exit_shared.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(d) = guard.0.take() {
                        Poll::Ready(d)
                    } else {
                        guard.1 = Some(cx.waker().clone());
                        Poll::Pending
                    }
                })
                .await;

                if stopping_flag.load(Ordering::SeqCst) {
                    return;
                }
                let matches_active = {
                    let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
                    if guard.child.as_ref().is_some_and(|c| c.id == watched_session) {
                        guard.origin = None;
                        guard.write_token = None;
                        guard.child = None;
                        true
                    } else {
                        false
                    }
                };
                if matches_active {
                    set_global_status(HostStatus::error(
                        "serve_exited",
                        "Reopen or restart the server to reconnect.",
                        Some(detail),
                    ));
                }
            });

            let ready = HostStatus::ready(origin, version);
            set_global_status(ready.clone());
            ready
        }
        Err(StartError::Failure(status)) => {
            set_global_status(status.clone());
            status
        }
    }
}

pub fn stop_host() {
    {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        guard.session_id = guard.session_id.saturating_add(1);
    }
    stop_child_process();
    set_global_status(HostStatus::stopped());
}
