use crate::async_bridge::run_blocking;
use crate::contract::{
    CLI_NOT_FOUND, CLI_NOT_FOUND_ACTION, CLI_NOT_FOUND_DETAIL, HealthCheck, RhEnvironment,
    SUPPORTED_PROTOCOL, ServeHandshake, check_health, clean_install_command, parse_serve_handshake, rh_command,
};
#[cfg(unix)]
use crate::contract::{LoginShellParse, login_shell_command, parse_login_shell_output};
use crate::state::{
    ActiveChild, ChildProcess, HostStatus, current_host_status, mark_child_exited, runtime,
    set_host_status, stop_child_process,
};
use serde_json::Value;
use std::io::{BufReader, Read};
use std::process::{ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

#[cfg(unix)]
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_millis(10_000);
const SERVE_HANDSHAKE_TIMEOUT: Duration = Duration::from_millis(30_000);
const HEALTH_TIMEOUT: Duration = Duration::from_millis(5_000);
const OUTPUT_TAIL_CHARS: usize = 2_000;
const HANDSHAKE_LINE_MAX_BYTES: usize = 8_192;

#[cfg(unix)]
const SHELL_REPAIR: &str =
    r#"Check that "$SHELL -ilc true" finishes quickly in Terminal, then reopen the app."#;
const SERVE_REPAIR: &str =
    "Restart Repo Harness Desktop. If the problem persists, reinstall the app.";
const UPDATE_REPAIR: &str = "Update Repo Harness Desktop, then reopen the app.";
const INSTALL_RETIRED: &str = "install_state_protocol_retired";
const INSTALL_REPAIR_FAILED: &str = "clean_install_failed";
const INSTALL_REPAIR: &str = "Repair the recognized old Repo Harness installation and reconnect.";
static INSTALL_REPAIR_RUNNING: AtomicBool = AtomicBool::new(false);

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

#[cfg(unix)]
fn read_login_shell_env() -> Result<RhEnvironment, StartError> {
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

    let mut child = std::process::Command::new(&shell)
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
    process: ChildProcess,
    stdin: Option<ChildStdin>,
    reaped: Arc<AtomicBool>,
    stopping: Arc<AtomicBool>,
    handshake: ServeHandshake,
    version: String,
    exit_shared: Arc<Mutex<Option<String>>>,
}

fn spawn_and_verify_server(
    session_id: u64,
    env: &RhEnvironment,
) -> Result<SpawnedServer, StartError> {
    let spawned = rh_command(env).and_then(|mut cmd| {
        ChildProcess::spawn(
            cmd.args(["operator", "serve", "--port", "0", "--exit-on-stdin-close"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped()),
        )
    });
    let (mut child, process) = spawned.map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            StartError::new(
                CLI_NOT_FOUND,
                CLI_NOT_FOUND_ACTION,
                Some(CLI_NOT_FOUND_DETAIL.to_owned()),
            )
        } else {
            StartError::new("serve_start_failed", SERVE_REPAIR, Some(err.to_string()))
        }
    })?;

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
    let exit_shared: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let reaped_copy = Arc::clone(&reaped);
    let stopping_copy = Arc::clone(&stopping);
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
        {
            let mut guard = exit_copy.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(detail.clone());
        }
        if !stopping_copy.load(Ordering::SeqCst) {
            mark_child_exited(session_id, detail);
        }
    });

    let terminate_early = |stdin_opt: &mut Option<ChildStdin>| {
        stopping.store(true, Ordering::SeqCst);
        drop(stdin_opt.take());
        process.terminate_if_alive(&reaped);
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
                    "rh operator serve did not print its Operator Protocol {SUPPORTED_PROTOCOL} handshake within {} ms",
                    SERVE_HANDSHAKE_TIMEOUT.as_millis()
                )),
            ));
        }
    };

    let handshake = match check_startup_handshake(&first_line) {
        Ok(handshake) => handshake,
        Err(err) => {
            terminate_early(&mut stdin_holder);
            return Err(err);
        }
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
        process,
        stdin: stdin_holder,
        reaped,
        stopping,
        handshake,
        version,
        exit_shared,
    })
}

fn exit_detail_or_stderr(
    exit_shared: &Arc<Mutex<Option<String>>>,
    stderr_tail: &Arc<Mutex<String>>,
) -> String {
    if let Some(detail) = exit_shared.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return detail;
    }
    let tail = stderr_tail.lock().unwrap_or_else(|e| e.into_inner()).trim().to_owned();
    if tail.is_empty() {
        "rh operator serve closed stdout unexpectedly".to_owned()
    } else {
        tail
    }
}

fn check_startup_handshake(line: &str) -> Result<ServeHandshake, StartError> {
    if serde_json::from_str::<Value>(line).ok() == Some(serde_json::json!({"error": INSTALL_RETIRED})) {
        return Err(StartError::new(INSTALL_RETIRED, INSTALL_REPAIR, None));
    }
    parse_serve_handshake(line).ok_or_else(|| {
        StartError::new(
            "serve_url_invalid",
            UPDATE_REPAIR,
            // The first stdout line can contain the server's write token.
            Some(format!(
                "Desktop requires the Operator Protocol {SUPPORTED_PROTOCOL} startup handshake."
            )),
        )
    })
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
                "Desktop requires Operator Protocol {SUPPORTED_PROTOCOL}. The server reported {protocol}."
            )),
        )),
        HealthCheck::ServerNewer { protocol, .. } => Err(StartError::new(
            "protocol_unsupported",
            UPDATE_REPAIR,
            Some(format!(
                "Desktop requires Operator Protocol {SUPPORTED_PROTOCOL}. The server reported {protocol}."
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
        (guard.session_id, guard.rh_environment.clone())
    };
    set_host_status(HostStatus::starting());

    let started = run_blocking(move || -> Result<(RhEnvironment, SpawnedServer), StartError> {
        let env = match cached_env {
            Some(existing) => existing,
            #[cfg(unix)]
            None => read_login_shell_env()?,
            #[cfg(windows)]
            None => RhEnvironment,
        };
        let spawned = spawn_and_verify_server(session_id, &env)?;
        Ok((env, spawned))
    })
    .await;

    match started {
        Ok((env, spawned)) => {
            let origin = spawned.handshake.url.clone();
            let version = spawned.version.clone();
            let exit_shared = Arc::clone(&spawned.exit_shared);
            let stopping_flag = Arc::clone(&spawned.stopping);

            let stale = {
                let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
                if guard.session_id != spawned.session_id {
                    Some((spawned.process, spawned.reaped, spawned.stdin))
                } else {
                    guard.rh_environment = Some(env);
                    guard.origin = Some(origin.clone());
                    guard.write_token = Some(spawned.handshake.write_token.clone());
                    guard.child = Some(ActiveChild {
                        id: spawned.session_id,
                        process: spawned.process,
                        stdin: spawned.stdin,
                        reaped: spawned.reaped,
                        stopping: spawned.stopping,
                    });
                    None
                }
            };

            if let Some((process, reaped, stdin)) = stale {
                stopping_flag.store(true, Ordering::SeqCst);
                drop(stdin);
                process.terminate_if_alive(&reaped);
                let stopped = HostStatus::stopped();
                set_host_status(stopped.clone());
                return stopped;
            }

            let early_exit = exit_shared.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(detail) = early_exit {
                if !stopping_flag.load(Ordering::SeqCst) {
                    mark_child_exited(spawned.session_id, detail);
                    return current_host_status();
                }
            }

            let ready = HostStatus::ready(origin, version);
            set_host_status(ready.clone());
            ready
        }
        Err(StartError::Failure(status)) => {
            set_host_status(status.clone());
            status
        }
    }
}

fn installed_receipt(stdout: &[u8]) -> bool {
    serde_json::from_slice::<Value>(stdout).ok()
        .and_then(|receipt| receipt.pointer("/installed_state/core/version").and_then(Value::as_str).map(|version| !version.is_empty()))
        .unwrap_or(false)
}

fn retirement_preview(stdout: &[u8]) -> bool {
    serde_json::from_slice::<Value>(stdout).ok().map(|value| {
        let files = value.get("retire").and_then(Value::as_array);
        let blocks = value.get("retire_blocks").and_then(Value::as_array);
        let valid = |items: &Vec<Value>| items.iter().all(|path| path.as_str().is_some_and(|path| !path.is_empty()));
        value.get("preserves_user_data").and_then(Value::as_bool) == Some(true)
            && files.is_some_and(valid)
            && (value.get("retire_blocks").is_none() || blocks.is_some_and(valid))
            && (files.is_some_and(|items| !items.is_empty()) || blocks.is_some_and(|items| !items.is_empty()))
    }).unwrap_or(false)
}

/// User-selected repair from a healthy console or a previously failed repair.
/// The bundled installer independently proves the old ownership before stopping
/// the live host; the UI's cached setup result is never permission to mutate.
pub async fn repair_installation() -> HostStatus {
    let current = current_host_status();
    let retry = current.phase == "error" && matches!(current.error_code.as_deref(), Some(INSTALL_REPAIR_FAILED));
    if (current.phase != "ready" && !retry && !(current.phase == "error" && current.error_code.as_deref() == Some(INSTALL_RETIRED)))
        || INSTALL_REPAIR_RUNNING.swap(true, Ordering::SeqCst) {
        return current;
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) { INSTALL_REPAIR_RUNNING.store(false, Ordering::SeqCst); }
    }
    let _release = Release;
    let cached_env = runtime().lock().unwrap_or_else(|e| e.into_inner()).rh_environment.clone();
    let installed = run_blocking(move || -> Result<bool, StartError> {
        let env = match cached_env {
            Some(existing) => existing,
            #[cfg(unix)]
            None => read_login_shell_env()?,
            #[cfg(windows)]
            None => RhEnvironment,
        };
        if !retry {
            let preview = clean_install_command(&env).and_then(|mut command| command.arg("--dry-run")
                .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).output());
            if !preview.is_ok_and(|output| output.status.success() && retirement_preview(&output.stdout)) {
                return Ok(false); // stale/unknown state, leave the running console alone.
            }
        }
        stop_child_process();
        set_host_status(HostStatus::starting());
        let result = clean_install_command(&env).and_then(|mut command| command
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).output());
        match result {
            Ok(output) if output.status.success() && installed_receipt(&output.stdout) => Ok(true),
            _ => Err(StartError::new(INSTALL_REPAIR_FAILED,
                "The repair was not completed. Existing files were not assumed safe to delete. Try repair again.", None)),
        }
    }).await;
    match installed {
        Ok(true) => start_host().await,
        Ok(false) => current,
        Err(StartError::Failure(status)) => {
            set_host_status(status.clone());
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
    set_host_status(HostStatus::stopped());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn clean_repair_requires_the_installed_state_receipt() {
        assert!(installed_receipt(br#"{"installed_state":{"core":{"version":"0.48.0"}}}"#));
        assert!(!installed_receipt(br#"{"retire":[],"preserves_user_data":true}"#));
        assert!(!installed_receipt(b"not json"));
    }

    #[test]
    fn repair_preview_requires_nonempty_safe_retirement() {
        assert!(retirement_preview(br#"{"retire":["/home/u/.repo-harness/install-state.json"],"preserves_user_data":true}"#));
        assert!(!retirement_preview(br#"{"retire":[],"preserves_user_data":true}"#));
        assert!(retirement_preview(br#"{"retire":[],"retire_blocks":["/home/u/.config/git/ignore"],"preserves_user_data":true}"#));
        assert!(!retirement_preview(br#"{"retire":["/old"],"retire_blocks":[""],"preserves_user_data":true}"#));
        assert!(!retirement_preview(br#"{"retire":[""],"preserves_user_data":true}"#));
        assert!(!retirement_preview(br#"{"retire":["/old"],"preserves_user_data":false}"#));
        assert!(!retirement_preview(b"not json"));
    }

    #[test]
    fn only_exact_obsolete_install_marker_offers_clean_repair() {
        let StartError::Failure(status) = check_startup_handshake(r#"{"error":"install_state_protocol_retired"}"#).unwrap_err();
        assert_eq!(status.error_code.as_deref(), Some(INSTALL_RETIRED));
        let StartError::Failure(status) = check_startup_handshake(r#"{"error":"install_state_invalid"}"#).unwrap_err();
        assert_eq!(status.error_code.as_deref(), Some("serve_url_invalid"));
        let StartError::Failure(status) = check_startup_handshake(r#"{"error":"install_state_protocol_retired","extra":true}"#).unwrap_err();
        assert_eq!(status.error_code.as_deref(), Some("serve_url_invalid"));
    }

    use std::io::{BufRead, Write};
    use std::net::TcpListener;

    fn verify_test_health(health: Value) -> Result<String, StartError> {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let body = health.to_string();
        std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            stream.set_read_timeout(Some(HEALTH_TIMEOUT)).unwrap();
            let mut lines = BufReader::new(&stream).lines();
            assert_eq!(lines.next().unwrap().unwrap(), "GET /healthz HTTP/1.1");
            for line in lines {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len(),
            ).unwrap();
        });
        verify_health(&origin)
    }

    #[test]
    fn older_operator_handshake_refuses_startup_and_recommends_rh_update() {
        // Protocol 3 printed the URL alone. The HTTP check also refuses Protocol 3.
        let older = json!({
            "ok": true, "service": "repo-harness-operator", "protocol": 3, "version": "0.38.5"
        });
        for (StartError::Failure(status), code) in [
            (
                check_startup_handshake("http://127.0.0.1:43210\n").unwrap_err(),
                "serve_url_invalid",
            ),
            (
                verify_test_health(older).unwrap_err(),
                "protocol_unsupported",
            ),
        ] {
            assert_eq!(status.error_code.as_deref(), Some(code));
            assert!(status.next_action.unwrap().contains("Update Repo Harness Desktop"));
            assert!(status.detail.unwrap().contains("Operator Protocol 4"));
            assert!(status.origin.is_none());
        }
    }

    #[test]
    fn published_operator_protocol_4_accepts_startup() {
        let line = r#"{"url":"http://127.0.0.1:43210","write_token":"test-token","protocol":4}"#;
        let handshake = check_startup_handshake(line).unwrap();
        for version in ["0.39.0", "0.39.1"] {
            let health = json!({
                "ok": true, "service": "repo-harness-operator", "protocol": handshake.protocol, "version": version
            });
            assert_eq!(verify_test_health(health).unwrap(), version);
        }
    }
}
