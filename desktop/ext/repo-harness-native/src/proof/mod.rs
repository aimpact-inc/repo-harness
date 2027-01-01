//! Debug-only launcher. Only the host chooses the existing hc instance.
use herdr_client::{
    Client, Fault, Input, InputSender, InteractiveStream, ObserverStream, Output, Viewer,
};
use nsh_base::{Terminal, TerminalApi};
use nsh_core::prelude::*;
use nsh_herdr_terminal::Surface;
use std::{path::PathBuf, sync::OnceLock};
use tokio::{runtime::Runtime, sync::watch};

#[derive(serde::Deserialize)]
struct Target {
    socket: PathBuf,
    core: String,
    address: String,
    created_ms: u64,
    observe: bool,
}

enum View {
    Watch(ObserverStream),
    Control(InteractiveStream),
}
impl View {
    async fn next(&mut self) -> Option<Output> {
        match self {
            Self::Watch(s) => s.recv().await,
            Self::Control(s) => s.recv().await,
        }
    }
}

async fn open(t: Target, (cols, rows): (u16, u16)) -> Result<View, Fault> {
    let pin: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../src/core/terminal/herdr-core-pin.json"
    ))
    .map_err(|_| Fault::Outdated)?;
    let minimum = pin["min_version"].as_str().ok_or(Fault::Outdated)?;
    let id = herdr_client::Target {
        core: t.core,
        address: t.address,
        created_ms: t.created_ms,
    };
    let client = Client::connect_existing(&t.socket, id, Some(minimum)).await?;
    if t.observe {
        Ok(View::Watch(client.observe(cols, rows).await?))
    } else {
        Ok(View::Control(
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

fn runtime() -> Result<&'static Runtime, Fault> {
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

#[derive(Clone, PartialEq, Props)]
pub struct HerdrTerminalProps {
    /// Accessibility name of this test terminal.
    pub label: Prop<SharedString>,
}

/// A single existing hc terminal selected by the native test launcher.
#[component]
pub fn HerdrTerminal(props: HerdrTerminalProps) -> impl IntoElement {
    let target = std::env::var("RH_TERMINAL_PROOF")
        .ok()
        .and_then(|s| serde_json::from_str::<Target>(&s).ok());
    let observe = target.as_ref().is_none_or(|t| t.observe);
    let surface = Surface::new(observe);
    let screen = component_ref::<Terminal>();
    let input = stored(None::<InputSender>);
    let (layout, mut size) = watch::channel(None);
    let status = signal("Connecting");
    let consumed = signal(0usize);
    let send = move |msg| {
        input.with(|tx| {
            if tx.as_ref().is_some_and(|tx| tx.send(msg).is_err()) {
                status.set("Input not delivered");
            }
        })
    };
    let renderer = surface.clone();
    spawn(async move {
        let connect = async {
            let target = target.ok_or(Fault::Refused)?;
            let first = size
                .wait_for(Option::is_some)
                .await
                .map_err(|_| Fault::Down)?
                .ok_or(Fault::Down)?;
            let view = runtime()?
                .spawn(open(target, first))
                .await
                .map_err(|_| Fault::Down)??;
            Ok::<_, Fault>((view, first))
        };
        let (mut session, first) = match connect.await {
            Ok(pair) => pair,
            Err(reason) => {
                status.set(match reason {
                    Fault::Down => "Disconnected",
                    Fault::Outdated => "Unsupported core",
                    Fault::Refused => "Target refused",
                });
                return;
            }
        };
        let mut painted = false;
        while let Some(item) = session.next().await {
            let Some(api) = screen.api::<TerminalApi>() else {
                break;
            };
            let n = renderer.render(&api, item);
            consumed.update(|count| *count += n);
            if !painted && n != 0 {
                painted = true;
                status.set(if observe { "Observe" } else { "Interactive" });
                if let View::Control(control) = &session {
                    input.replace(Some(control.input.clone()));
                    if let Some((c, r)) = (*size.borrow_and_update()).filter(|s| *s != first) {
                        send(Input::Size(c, r));
                    }
                    api.focus();
                }
            }
        }
        input.replace(None);
        status.set("Disconnected");
        if let Some(api) = screen.api::<TerminalApi>() {
            api.reset();
        }
    });
    let counter = surface.clone();
    view()
        .flex_1()
        .child(
            text(move || {
                let grid = counter
                    .applied()
                    .map(|s| format!(" · {}×{}", s.cols, s.rows))
                    .unwrap_or_default();
                format!("{}{} · {} bytes", status.get(), grid, consumed.get())
            })
            .app_class("text-foreground"),
        )
        .child(surface.view(
            &screen,
            move || props.label.get(),
            || None,
            send,
            move |c, r| {
                layout.send_replace(Some((c, r)));
                if !observe {
                    send(Input::Size(c, r));
                }
            },
        ))
}
#[cfg(test)]
mod tests {
    use super::*;

    async fn attempt(target: Target) -> Result<Output, Fault> {
        open(target, (80, 24))
            .await?
            .next()
            .await
            .ok_or(Fault::Down)
    }

    #[tokio::test]
    async fn absent_socket_stays_absent() {
        let socket = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let target = Target {
            socket: socket.clone(),
            core: "missing".into(),
            address: "t1".into(),
            created_ms: 0,
            observe: true,
        };
        assert!(matches!(attempt(target).await, Err(Fault::Down)));
        assert!(!socket.exists());
    }

    #[tokio::test]
    #[ignore = "needs a running isolated RH_TERMINAL_PROOF target"]
    async fn live_observer_requires_the_exact_core_and_instance() {
        let target = || {
            let mut t: Target =
                serde_json::from_str(&std::env::var("RH_TERMINAL_PROOF").unwrap()).unwrap();
            t.observe = true;
            t
        };
        let mut changed = target();
        changed.core.push('x');
        assert!(matches!(attempt(changed).await, Err(Fault::Refused)));
        let mut recycled = target();
        recycled.created_ms += 1;
        assert!(matches!(attempt(recycled).await, Err(Fault::Refused)));
        assert!(matches!(
            attempt(target()).await,
            Ok(Output::Grid(1.., 1..))
        ));
    }
}
