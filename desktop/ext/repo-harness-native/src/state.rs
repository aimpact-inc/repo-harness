use crate::contract::RhEnvironment;
use nsh_core::prelude::*;
use std::future::poll_fn;
use std::io;
#[cfg(windows)]
use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
#[cfg(windows)]
use std::os::windows::process::{ChildExt, CommandExt};
use std::process::{Child, ChildStdin, Command};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::Once;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Poll, Waker};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{CREATE_SUSPENDED, ResumeThread, TerminateProcess};

/// Reactive host status exposed to TSX (never contains `write_token` or `rh_environment`).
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

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct HostStatusEvent {
    pub seq: u32,
    pub status: HostStatus,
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

pub struct ChildProcess {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    handle: OwnedHandle,
    #[cfg(windows)]
    _job: OwnedHandle,
}

impl ChildProcess {
    #[cfg(unix)]
    pub fn spawn(cmd: &mut Command) -> io::Result<(Child, Self)> {
        let child = cmd.spawn()?;
        let process = Self { pid: child.id() };
        Ok((child, process))
    }

    #[cfg(windows)]
    pub fn spawn(cmd: &mut Command) -> io::Result<(Child, Self)> {
        use std::ptr::null;

        // SAFETY: Null attributes create a non-inheritable handle and no name.
        let raw_job = unsafe { CreateJobObjectW(null(), null()) };
        if raw_job.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: CreateJobObjectW returned a valid handle owned by this process.
        let job = unsafe { OwnedHandle::from_raw_handle(raw_job) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: The initialized limits buffer matches the information class and size.
        if unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }

        // Assign the job before the main thread can start any descendants.
        let mut child = cmd.creation_flags(CREATE_SUSPENDED).spawn()?;
        let attach = (|| {
            let handle = child.as_handle().try_clone_to_owned()?;
            // SAFETY: Both handles are owned and valid for the call.
            if unsafe { AssignProcessToJobObject(job.as_raw_handle(), handle.as_raw_handle()) } == 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: This is the main thread handle of the child spawned suspended above.
            if unsafe { ResumeThread(child.main_thread_handle().as_raw_handle()) } == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            Ok(handle)
        })();
        match attach {
            Ok(handle) => Ok((child, Self { handle, _job: job })),
            Err(err) => {
                let _ = child.kill();
                Err(err)
            }
        }
    }

    pub fn terminate_if_alive(&self, reaped: &AtomicBool) {
        if !reaped.load(Ordering::SeqCst) {
            #[cfg(unix)]
            self.signal(libc::SIGTERM);
            #[cfg(windows)]
            self.kill();
        }
    }

    pub fn kill(&self) {
        #[cfg(unix)]
        self.signal(libc::SIGKILL);
        #[cfg(windows)]
        // SAFETY: The owned handle refers to this child even after it exits.
        unsafe {
            TerminateProcess(self.handle.as_raw_handle(), 1);
        }
    }

    #[cfg(unix)]
    fn signal(&self, signal: libc::c_int) {
        if let Ok(raw_pid) = i32::try_from(self.pid) {
            unsafe {
                libc::kill(raw_pid, signal);
            }
        }
    }
}

pub struct ActiveChild {
    pub id: u64,
    pub process: ChildProcess,
    pub stdin: Option<ChildStdin>,
    pub reaped: Arc<AtomicBool>,
    pub stopping: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct HostRuntime {
    pub session_id: u64,
    pub origin: Option<String>,
    pub write_token: Option<String>,
    pub rh_environment: Option<RhEnvironment>,
    pub child: Option<ActiveChild>,
    pub status: HostStatus,
    pub status_seq: u32,
    pub next_waiter_id: u64,
    pub status_wakers: Vec<(u64, Waker)>,
}

static RUNTIME: OnceLock<Mutex<HostRuntime>> = OnceLock::new();
#[cfg(unix)]
static ATEXIT_INIT: Once = Once::new();

pub fn runtime() -> &'static Mutex<HostRuntime> {
    #[cfg(unix)]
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
        // Close stdin before signaling the child.
        drop(active.stdin.take());
        active.process.terminate_if_alive(&active.reaped);
    }
}

#[cfg(unix)]
extern "C" fn cleanup_child_on_exit() {
    if let Some(rt) = RUNTIME.get() {
        if let Ok(mut guard) = rt.try_lock() {
            guard.origin = None;
            guard.write_token = None;
            if let Some(mut active) = guard.child.take() {
                active.stopping.store(true, Ordering::SeqCst);
                drop(active.stdin.take());
                active.process.terminate_if_alive(&active.reaped);
            }
        }
    }
}

pub fn set_host_status(status: HostStatus) {
    let wakers: Vec<Waker> = {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        guard.status = status;
        guard.status_seq = guard.status_seq.wrapping_add(1);
        guard.status_wakers.drain(..).map(|(_, w)| w).collect()
    };
    for w in wakers {
        w.wake();
    }
}

pub fn mark_child_exited(session_id: u64, detail: String) {
    let wakers: Vec<Waker> = {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        if !guard.child.as_ref().is_some_and(|c| c.id == session_id) {
            return;
        }
        guard.origin = None;
        guard.write_token = None;
        guard.child = None;
        guard.status = HostStatus::error(
            "serve_exited",
            "Reopen or restart the server to reconnect.",
            Some(detail),
        );
        guard.status_seq = guard.status_seq.wrapping_add(1);
        guard.status_wakers.drain(..).map(|(_, w)| w).collect()
    };
    for w in wakers {
        w.wake();
    }
}

pub fn current_host_status() -> HostStatus {
    runtime().lock().unwrap_or_else(|e| e.into_inner()).status.clone()
}

pub fn current_status_seq() -> u32 {
    runtime().lock().unwrap_or_else(|e| e.into_inner()).status_seq
}

struct StatusWaiterGuard(u64);

impl Drop for StatusWaiterGuard {
    fn drop(&mut self) {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        guard.status_wakers.retain(|(id, _)| *id != self.0);
    }
}

pub async fn wait_host_status(after_seq: u32) -> HostStatusEvent {
    let waiter_id = {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        guard.next_waiter_id = guard.next_waiter_id.wrapping_add(1);
        guard.next_waiter_id
    };
    let _drop_guard = StatusWaiterGuard(waiter_id);

    poll_fn(move |cx| {
        let mut guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        if guard.status_seq != after_seq {
            return Poll::Ready(HostStatusEvent {
                seq: guard.status_seq,
                status: guard.status.clone(),
            });
        }
        if let Some((_, existing)) = guard.status_wakers.iter_mut().find(|(id, _)| *id == waiter_id)
        {
            *existing = cx.waker().clone();
        } else {
            guard.status_wakers.push((waiter_id, cx.waker().clone()));
        }
        Poll::Pending
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::sync::atomic::AtomicBool;
    use std::task::{Context, Wake};

    struct FlagWaker(Arc<AtomicBool>);

    impl Wake for FlagWaker {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn host_status_updates_sequence_and_wakes_waiter() {
        let seq0 = current_status_seq();
        let mut immediate_fut = Box::pin(wait_host_status(seq0));
        let woken = Arc::new(AtomicBool::new(false));
        let waker = Waker::from(Arc::new(FlagWaker(Arc::clone(&woken))));
        let mut cx = Context::from_waker(&waker);
        assert!(matches!(immediate_fut.as_mut().poll(&mut cx), Poll::Pending));

        let next = HostStatus::error("protocol_unsupported", "Update CLI", Some("old".into()));
        let sender_handle = std::thread::spawn(move || {
            set_host_status(next);
        });
        sender_handle.join().expect("sender thread");

        assert!(woken.load(Ordering::SeqCst));
        let seq1 = current_status_seq();
        assert_eq!(seq1, seq0.wrapping_add(1));
        assert_eq!(current_host_status().error_code.as_deref(), Some("protocol_unsupported"));

        match immediate_fut.as_mut().poll(&mut cx) {
            Poll::Ready(ev) => {
                assert_eq!(ev.seq, seq1);
                assert_eq!(ev.status.phase, "error");
                assert_eq!(ev.status.error_code.as_deref(), Some("protocol_unsupported"));
            }
            Poll::Pending => panic!("wait_host_status did not resolve after set_host_status"),
        }

        // Past-seq wait resolves immediately without blocking.
        let mut past_fut = Box::pin(wait_host_status(seq0));
        match past_fut.as_mut().poll(&mut cx) {
            Poll::Ready(ev) => assert_eq!(ev.seq, seq1),
            Poll::Pending => panic!("stale after_seq wait should resolve immediately"),
        }
    }
}
