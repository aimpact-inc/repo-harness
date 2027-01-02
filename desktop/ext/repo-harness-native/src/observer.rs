use herdr_client::{Client, Fault, Input, InteractiveStream, ObserverStream, Output, Viewer};
use nsh_base::{Terminal, TerminalApi};
use nsh_core::desktop::MenuRole;
use nsh_core::element::desktop::MenuItem;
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
    interactive: bool,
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
    retained: Option<String>,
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
    // A shell reports no status, and the service takes null for that.
    let status = match &t["status"] {
        Value::Null => Value::Null,
        status => json!({"state":status["state"],"app":status["app"]}),
    };
    let foreground = if fg.is_null() { Value::Null } else { json!({"pid":fg["pid"],"name":fg["name"],"cwd":fg["cwd"],"argv":[fg["argv"][0]]}) };
    let facts = json!({"core":core,"created_ms":created_ms,"terminal":{
        "address":address,"state":t["state"],"turn":t["turn"],"pid":t["pid"],"labels":t["labels"],
        "status":status,
        "foreground":foreground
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
    if reply["interactive"] != selection.interactive {
        return Err(Fault::Refused);
    }
    let expiry = reply["expires_at"].as_u64().ok_or(Fault::Refused)?;
    let remaining = (UNIX_EPOCH + Duration::from_millis(expiry))
        .duration_since(SystemTime::now())
        .map_err(|_| Fault::Refused)?;
    Ok((start + LEASE).min(Instant::now() + remaining))
}

pub(crate) enum Session {
    Watch(ObserverStream),
    Control(InteractiveStream),
}
impl Session {
    pub(crate) async fn next(&mut self) -> Option<Output> {
        match self {
            Self::Watch(s) => s.recv().await,
            Self::Control(s) => s.recv().await,
        }
    }
}

pub(crate) async fn attach(
    socket: &std::path::Path,
    id: herdr_client::Target,
    (cols, rows): (u16, u16),
    interactive: bool,
) -> Result<Session, Fault> {
    let pin: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../src/core/terminal/herdr-core-pin.json"
    ))
    .map_err(|_| Fault::Outdated)?;
    let minimum = pin["min_version"].as_str().ok_or(Fault::Outdated)?;
    let client = Client::connect_existing(socket, id, Some(minimum)).await?;
    if !interactive {
        Ok(Session::Watch(client.observe(cols, rows).await?))
    } else {
        Ok(Session::Control(
            client
                .interactive(Viewer {
                    cols,
                    rows,
                    foreground: None,
                    background: None,
                    again: false,
                })
                .await?,
        ))
    }
}

async fn serve(
    selection: Selection,
    size: (u16, u16),
    tx: &mpsc::Sender<Update>,
    mut inputs: mpsc::Receiver<Input>,
    mut layout: watch::Receiver<Option<(u16, u16)>>,
) -> Result<(), Fault> {
    let socket = endpoint()?;
    let lookup = selection.authorize(Value::Null).await?;
    let address = lookup["address"].as_str().ok_or(Fault::Refused)?;
    let (id, proof) = inspect(&socket, address).await?;
    let finished = proof["terminal"]["state"] == "finished";
    let mut deadline = verify(&selection, proof).await?;
    if finished {
        // Upstream hc refuses attach for finished terminals. Read the retained screen
        // directly from the same native core; no terminal contents cross HTTP.
        if selection.interactive { return Err(Fault::Refused); }
        let read: Value = herdr_client::call_on(
            &socket, &id.core, "terminal.read", &json!({"terminal":address,"lines":200}),
        ).await?;
        let text = read["text"].as_str().ok_or(Fault::Refused)?;
        let complete = read["complete"].as_bool().ok_or(Fault::Refused)?;
        let retained = retained_screen(text, complete);
        let mut first = Some(retained);
        loop {
            let (current, proof) = inspect(&socket, address).await?;
            if current.core != id.core || current.created_ms != id.created_ms || proof["terminal"]["state"] != "finished" {
                return Err(Fault::Refused);
            }
            let renewed = verify(&selection, proof).await?;
            if tx.is_closed() || Instant::now() >= deadline.min(renewed) { return Err(Fault::Refused); }
            deadline = renewed;
            tx.send(Update { deadline, frames: Vec::new(), retained: first.take() }).await.map_err(|_| Fault::Down)?;
            tokio::time::sleep(Duration::from_millis(750)).await;
        }
    }
    let mut stream = attach(&socket, id, size, selection.interactive).await?;
    loop {
        // Collect only the input already queued before checking the assignment.
        // A blocked request, hidden tab or expired view must never replay keystrokes.
        let mut frames = Vec::new();
        let mut keys = Vec::new();
        tokio::select! {
            first=stream.next()=>frames.push(first.ok_or(Fault::Down)?),
            first=inputs.recv(),if selection.interactive=>keys.push(first.ok_or(Fault::Down)?),
            changed=layout.changed(),if selection.interactive=>{
                changed.map_err(|_|Fault::Down)?;
                if let Some((cols,rows))=*layout.borrow_and_update(){
                    keys.push(Input::Size(cols,rows));
                }
            }
            _=tokio::time::sleep(Duration::from_millis(750))=>{}
        }
        if !frames.is_empty() {
            let flush = tokio::time::sleep(Duration::from_millis(if selection.interactive {
                12
            } else {
                80
            }));
            tokio::pin!(flush);
            while frames.len() < 64 {
                tokio::select! {
                    _=&mut flush=>break,
                    item=stream.next()=>frames.push(item.ok_or(Fault::Down)?),
                }
            }
        }
        while keys.len() < 64 {
            let Ok(key) = inputs.try_recv() else { break };
            keys.push(key);
        }
        let (_, proof) = inspect(&socket, address).await?;
        let renewed = verify(&selection, proof).await?;
        if tx.is_closed() || Instant::now() >= deadline.min(renewed) {
            return Err(Fault::Refused);
        }
        deadline = renewed;
        if let Session::Control(control) = &stream {
            for key in keys {
                control.input.send(key).map_err(|_| Fault::Down)?;
            }
        }
        tx.send(Update { deadline, frames, retained: None })
            .await
            .map_err(|_| Fault::Down)?;
    }
}

// terminal.read is rendered screen text, not an ANSI program. Keep visible text
// and line breaks only, and mark actual incomplete history without claiming success.
fn retained_screen(text: &str, complete: bool) -> String {
    let mut plain = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\n' => plain.push_str("\r\n"),
            '\t' => plain.push(' '),
            c if !c.is_control() => plain.push(c),
            _ => {}
        }
    }
    if !complete { plain.push_str("\r\n[…]"); }
    plain
}

/// A layout operation supplied by the owner of the dock.
#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PaneAction {
    pub id: SharedString,
    pub label: SharedString,
    pub disabled: bool,
}

#[derive(Clone, PartialEq, Event)]
pub enum WorkerTerminalEvent {
    /// User chose a layout action. This never sends input to the terminal.
    #[args(id)]
    PaneAction(SharedString),
}

#[derive(Clone, PartialEq, Props)]
pub struct WorkerTerminalProps {
    /// Extra actions after the standard selection commands in Code mode.
    #[prop(default)]
    pub pane_actions: Prop<Vec<PaneAction>>,
    /// The native service must also grant input for this repository.
    #[prop(default = false)]
    pub interactive: Prop<bool>,
    /// Takes the keyboard once live, and again on each new number; 0 leaves it.
    #[prop(default = 0)]
    pub focus_request: Prop<u32>,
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

/// One terminal, bound for its entire lifetime to a single verified thread.
#[component]
pub fn WorkerTerminal(
    props: WorkerTerminalProps,
    cx: Scope<WorkerTerminalEvent>,
) -> impl IntoElement {
    let interactive = props.interactive.get_untracked();
    let selection = Selection {
        interactive,
        repository_id: props.repository_id.get_untracked().to_string(),
        thread_id: props.thread_id.get_untracked().to_string(),
        binding: props.binding.get_untracked().to_string(),
    };
    let screen = component_ref::<Terminal>();
    let surface = Surface::new(!interactive);
    let (keys, inputs) = mpsc::channel(256);
    let (overflow, mut failed) = watch::channel(false);
    let ready = signal(false);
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
                    _=failed.changed()=>{},
                    _=serve(selection,first,&tx,inputs,size)=>{},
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
                if let Some(retained) = update.retained {
                    api.write_bytes(retained.as_bytes());
                    ready.set(true);
                    state.set(props.watching.get_untracked());
                }
                for frame in update.frames {
                    if renderer.render(&api, frame) > 0 && !ready.get_untracked() {
                        ready.set(true);
                        state.set(props.watching.get_untracked());
                    }
                }
            }
        }
        ready.set(false);
        if let Some(api) = screen.api::<TerminalApi>() {
            api.reset();
        }
        state.set(props.ended.get_untracked());
    });
    effect(move || {
        let wanted = props.focus_request.get() != 0;
        if interactive
            && wanted
            && ready.get()
            && let Some(api) = screen.api::<TerminalApi>()
        {
            api.focus();
        }
    });
    view()
        .flex_1()
        .child(when(
            move || !interactive || !ready.get(),
            move || text(move || state.get()).app_class("text-muted-foreground text-xs"),
        ))
        .child(
            surface
                .view(
                    &screen,
                    move || props.watching.get(),
                    || None,
                    move |key| {
                        if (ready.get_untracked() || matches!(key, Input::Automatic(_)))
                            && keys.try_send(key).is_err()
                        {
                            ready.set(false);
                            overflow.send_replace(true);
                        }
                    },
                    move |c, r| {
                        layout.send_replace(Some((c, r)));
                    },
                )
                .context_menu(move || {
                    let actions = props.pane_actions.get();
                    if actions.is_empty() {
                        return None;
                    }
                    let mut items = vec![
                        MenuItem::role(MenuRole::Copy),
                        MenuItem::role(MenuRole::SelectAll),
                        MenuItem::separator(),
                    ];
                    items.extend(actions.into_iter().map(|action| {
                        MenuItem::new(action.label.to_string())
                            .disabled(action.disabled)
                            .on_select(move || {
                                cx.emit(WorkerTerminalEvent::PaneAction(action.id.clone()))
                            })
                    }));
                    Some(items)
                }),
        )
}

#[cfg(test)]
mod retained_tests {
    use super::retained_screen;
    #[test]
    fn retained_screen_keeps_plain_output_and_marks_incomplete_history() {
        assert_eq!(retained_screen("done\nnext", true), "done\r\nnext");
        assert_eq!(retained_screen("failure\u{1b}\n", false), "failure\r\n\r\n[…]");
    }
}
