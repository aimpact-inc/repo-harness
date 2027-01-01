use herdr_client::{Client, Fault, Output};
use nsh_base::{Terminal, TerminalApi};
use nsh_core::prelude::*;
use nsh_herdr_terminal::Surface;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::OnceLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    runtime::Runtime,
    sync::{mpsc, watch},
};

pub(crate) fn runtime() -> Result<&'static Runtime, Fault> {
    static HOST: OnceLock<std::io::Result<Runtime>> = OnceLock::new();
    HOST.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
    })
    .as_ref()
    .map_err(|_| Fault::Down)
}

const LEASE: Duration = Duration::from_secs(3);
fn endpoint() -> Result<PathBuf, Fault> {
    #[cfg(unix)]
    {
        let host = crate::state::runtime()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let env = host.rh_environment.as_ref().ok_or(Fault::Down)?;
        Ok(herdr_client::endpoint::discover_with(|name| {
            env.get(name).map(Into::into)
        })?)
    }
    #[cfg(windows)]
    {
        Ok(herdr_client::endpoint::discover()?)
    }
}

#[derive(Clone, serde::Serialize)]
struct Selection {
    repository_id: String,
    thread_id: String,
    binding: String,
}
impl Selection {
    async fn authorize(&self, proof: Value) -> Result<Value, Fault> {
        let mut request = json!(self);
        request["proof"] = proof;
        let reply =
            tokio::task::spawn_blocking(move || crate::http_write::observe(request.to_string()))
                .await
                .map_err(|_| Fault::Down)?;
        if reply.status != 200 {
            return Err(Fault::Refused);
        }
        serde_json::from_str(&reply.body).map_err(|_| Fault::Refused)
    }
}

struct Update {
    deadline: Instant,
    frames: Vec<Output>,
}

// Keep command arguments, session records and output off the HTTP channel.
async fn inspect(
    path: &std::path::Path,
    address: &str,
) -> Result<(herdr_client::Target, Value), Fault> {
    let (core, t) = herdr_client::inspect::<Value>(path, address).await?;
    if t["address"] != address {
        return Err(Fault::Refused);
    }
    let created_ms = t["created_ms"].as_u64().ok_or(Fault::Refused)?;
    let fg = &t["foreground"];
    let facts = json!({"core":core,"created_ms":created_ms,"terminal":{
        "address":address,"state":t["state"],"turn":t["turn"],"pid":t["pid"],"labels":t["labels"],
        "status":{"state":t["status"]["state"],"app":t["status"]["app"]},
        "foreground":{"pid":fg["pid"],"name":fg["name"],"cwd":fg["cwd"],"argv":[fg["argv"][0]]}
    }});
    Ok((
        herdr_client::Target {
            core,
            address: address.into(),
            created_ms,
        },
        facts,
    ))
}

async fn verify(selection: &Selection, proof: Value) -> Result<Instant, Fault> {
    let start = Instant::now();
    let reply = selection.authorize(proof).await?;
    let expiry = reply["expires_at"].as_u64().ok_or(Fault::Refused)?;
    let remaining = (UNIX_EPOCH + Duration::from_millis(expiry))
        .duration_since(SystemTime::now())
        .map_err(|_| Fault::Refused)?;
    Ok((start + LEASE).min(Instant::now() + remaining))
}

async fn observe(
    selection: Selection,
    size: (u16, u16),
    tx: &mpsc::Sender<Update>,
) -> Result<(), Fault> {
    let socket = endpoint()?;
    let lookup = selection.authorize(Value::Null).await?;
    let address = lookup["address"].as_str().ok_or(Fault::Refused)?;
    let (id, proof) = inspect(&socket, address).await?;
    verify(&selection, proof).await?;
    let pin: Value = serde_json::from_str(include_str!(
        "../../../../src/core/terminal/herdr-core-pin.json"
    ))
    .map_err(|_| Fault::Outdated)?;
    let minimum = pin["min_version"].as_str().ok_or(Fault::Outdated)?;
    let client = Client::connect_existing(&socket, id, Some(minimum)).await?;
    let mut stream = client.observe(size.0, size.1).await?;
    loop {
        // Do not display bytes received during a reassignment until the live
        // roster and foreground have been checked again, even on the first paint.
        let mut frames = Vec::new();
        if let Ok(first) = tokio::time::timeout(Duration::from_millis(750), stream.recv()).await {
            frames.push(first.ok_or(Fault::Down)?);
            let flush = tokio::time::sleep(Duration::from_millis(80));
            tokio::pin!(flush);
            while frames.len() < 64 {
                tokio::select! {
                    _=&mut flush=>break,
                    item=stream.recv()=>frames.push(item.ok_or(Fault::Down)?),
                }
            }
        }
        let (_, proof) = inspect(&socket, address).await?;
        let deadline = verify(&selection, proof).await?;
        tx.send(Update { deadline, frames })
            .await
            .map_err(|_| Fault::Down)?;
    }
}

#[derive(Clone, PartialEq, Props)]
pub struct WorkerTerminalProps {
    /// Registration in the displayed conversation.
    pub repository_id: Prop<SharedString>,
    /// Public thread reference.
    pub thread_id: Prop<SharedString>,
    /// Opaque binding captured when the user opened the view.
    pub binding: Prop<SharedString>,
    /// Localized connection state.
    pub connecting: Prop<SharedString>,
    /// Localized refusal or disconnect state.
    pub ended: Prop<SharedString>,
    /// Localized live state.
    pub watching: Prop<SharedString>,
}

/// Read-only view of a single, continuously verified worker.
#[component]
pub fn WorkerTerminal(props: WorkerTerminalProps) -> impl IntoElement {
    let selection = Selection {
        repository_id: props.repository_id.get_untracked().to_string(),
        thread_id: props.thread_id.get_untracked().to_string(),
        binding: props.binding.get_untracked().to_string(),
    };
    let screen = component_ref::<Terminal>();
    let surface = Surface::new(true);
    let (layout, mut size) = watch::channel(None);
    let (tx, mut rx) = mpsc::channel(1);
    let state = signal(props.connecting.get_untracked());
    let renderer = surface.clone();
    spawn(async move {
        let first = size.wait_for(Option::is_some).await.ok().and_then(|s| *s);
        if let (Ok(host), Some(first)) = (runtime(), first) {
            host.spawn(async move {
                tokio::select! {
                    _=tx.closed()=>{},
                    _=observe(selection,first,&tx)=>{},
                }
            });
            let mut deadline = Instant::now() + Duration::from_secs(8);
            loop {
                let wait = deadline.saturating_duration_since(Instant::now());
                if wait.is_zero() {
                    break;
                }
                let update = tokio::select! {
                    biased;
                    _=timer(wait)=>break,
                    item=rx.recv()=>item,
                };
                let Some(update) = update else { break };
                let Some(api) = screen.api::<TerminalApi>() else {
                    break;
                };
                if Instant::now() >= deadline.min(update.deadline) {
                    break;
                }
                deadline = update.deadline;
                for frame in update.frames {
                    if renderer.render(&api, frame) > 0 {
                        state.set(props.watching.get_untracked());
                    }
                }
            }
        }
        if let Some(api) = screen.api::<TerminalApi>() {
            api.reset();
        }
        state.set(props.ended.get_untracked());
    });
    view()
        .flex_1()
        .child(text(move || state.get()).app_class("text-muted-foreground text-xs"))
        .child(surface.view(
            &screen,
            move || props.watching.get(),
            || None,
            |_| {},
            move |c, r| {
                layout.send_replace(Some((c, r)));
            },
        ))
}
