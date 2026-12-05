use std::future::poll_fn;
use std::sync::{Arc, Mutex};
use std::task::Poll;

/// Runs a blocking closure on a dedicated OS thread and wakes the NSH async
/// task once the result is ready, keeping the UI/engine thread responsive.
pub async fn run_blocking<T, F>(work: F) -> T
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let shared: Arc<Mutex<(Option<T>, Option<std::task::Waker>)>> =
        Arc::new(Mutex::new((None, None)));
    let worker_shared = Arc::clone(&shared);
    std::thread::spawn(move || {
        let result = work();
        let waker = {
            let mut guard = worker_shared.lock().unwrap_or_else(|e| e.into_inner());
            guard.0 = Some(result);
            guard.1.take()
        };
        if let Some(w) = waker {
            w.wake();
        }
    });

    poll_fn(move |cx| {
        let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(value) = guard.0.take() {
            Poll::Ready(value)
        } else {
            guard.1 = Some(cx.waker().clone());
            Poll::Pending
        }
    })
    .await
}
