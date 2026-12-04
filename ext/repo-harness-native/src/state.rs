use nsh_core::prelude::*;
use std::collections::HashMap;
use std::process::ChildStdin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock};

/// Reactive host status exposed to TSX (never contains `write_token` or `login_env`).
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HostStatus {
    /// "idle" | "starting" | "ready" | "error" | "stopped"
    pub phase: String,
    pub origin: Option<String>,
    pub version: Option<String>,
    pub error_code: Option<String>,
    pub next_action: Option<String>,
    pub detail: Option<String>,
}

impl Default for HostStatus {
    fn default() -> Self {
        Self {
            phase: "idle".to_owned(),
            origin: None,
            version: None,
            error_code: None,
            next_action: None,
            detail: None,
        }
    }
}

impl HostStatus {
    pub fn starting() -> Self {
        Self {
            phase: "starting".to_owned(),
            ..Self::default()
        }
    }

    pub fn ready(origin: String, version: String) -> Self {
        Self {
            phase: "ready".to_owned(),
            origin: Some(origin),
            version: Some(version),
            error_code: None,
            next_action: None,
            detail: None,
        }
    }

    pub fn error(
        code: impl Into<String>,
        next_action: impl Into<String>,
        detail: Option<String>,
    ) -> Self {
        Self {
            phase: "error".to_owned(),
            origin: None,
            version: None,
            error_code: Some(code.into()),
            next_action: Some(next_action.into()),
            detail,
        }
    }

    pub fn stopped() -> Self {
        Self {
            phase: "stopped".to_owned(),
            ..Self::default()
        }
    }
}

pub struct ActiveChild {
    pub id: u64,
    pub pid: u32,
    pub stdin: Option<ChildStdin>,
    pub reaped: Arc<AtomicBool>,
    pub stopping: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct HostRuntime {
    pub session_id: u64,
    pub origin: Option<String>,
    pub write_token: Option<String>,
    pub login_env: Option<HashMap<String, String>>,
    pub child: Option<ActiveChild>,
}

static RUNTIME: OnceLock<Mutex<HostRuntime>> = OnceLock::new();
static ATEXIT_INIT: Once = Once::new();

pub fn runtime() -> &'static Mutex<HostRuntime> {
    ATEXIT_INIT.call_once(|| unsafe {
        libc::atexit(cleanup_child_on_exit);
    });
    RUNTIME.get_or_init(|| Mutex::new(HostRuntime::default()))
}

pub fn stop_child_process() {
    let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
    guard.origin = None;
    guard.write_token = None;
    if let Some(mut active) = guard.child.take() {
        active.stopping.store(true, Ordering::SeqCst);
        // Drop stdin first so `--exit-on-stdin-close` exits even if SIGTERM is delayed.
        drop(active.stdin.take());
        terminate_if_alive(active.pid, &active.reaped);
    }
}

pub fn terminate_if_alive(pid: u32, reaped: &AtomicBool) {
    if !reaped.load(Ordering::SeqCst) {
        if let Ok(raw_pid) = i32::try_from(pid) {
            unsafe {
                libc::kill(raw_pid, libc::SIGTERM);
            }
        }
    }
}

extern "C" fn cleanup_child_on_exit() {
    if let Some(rt) = RUNTIME.get() {
        if let Ok(mut guard) = rt.try_lock() {
            guard.origin = None;
            guard.write_token = None;
            if let Some(mut active) = guard.child.take() {
                active.stopping.store(true, Ordering::SeqCst);
                drop(active.stdin.take());
                terminate_if_alive(active.pid, &active.reaped);
            }
        }
    }
}

pub fn set_global_status(status: HostStatus) {
    if let Some(sig) = try_global::<HostStatus>() {
        sig.set(status);
    }
}
