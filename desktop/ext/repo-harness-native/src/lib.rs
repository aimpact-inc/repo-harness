mod async_bridge;
mod contract;
mod http_write;
mod macos;
#[cfg(all(unix, debug_assertions))]
mod proof;
mod server;
mod state;
mod observer;
mod worktree;

use http_write::WriteHttpReply;
use nsh_core::prelude::*;
use sha2::{Digest, Sha256};
use state::{HostStatus, HostStatusEvent};
use worktree::NativeActionResult;

#[native_module("repo-harness-native")]
fn native(registry: &mut Registry) {
    #[cfg(all(unix, debug_assertions))]
    registry.register::<proof::HerdrTerminal>();
    registry.register::<observer::WorkerTerminal>();
    registry.module::<OperatorHost>();
}

/// Native host bridge for managing `rh operator serve`, Protocol 4 write
/// authentication, native worktree actions, Dock badges, and deep links.
#[module]
pub struct OperatorHost;

#[module]
impl OperatorHost {
    /// Starts (or restarts) `rh operator serve` using the user's login shell
    /// environment and the build's Operator Protocol.
    pub async fn start() -> HostStatus {
        server::start_host().await
    }

    /// Repairs the recognized old RH installation with the bundled CLI and reconnects.
    pub async fn repair_installation() -> HostStatus {
        server::repair_installation().await
    }

    /// Gracefully stops the managed `rh operator serve` process.
    pub fn stop() {
        server::stop_host();
    }

    /// Current status of the managed `rh operator serve` process.
    pub fn status() -> HostStatus {
        state::current_host_status()
    }

    /// Monotonic status sequence number for reactive waiters.
    pub fn status_seq() -> u32 {
        state::current_status_seq()
    }

    /// Resolves on the next host status transition after `after_seq`.
    pub async fn wait_status(after_seq: u32) -> HostStatusEvent {
        state::wait_host_status(after_seq).await
    }

    /// Sends an authenticated JSON POST to `/api/v1/...` using the native
    /// Protocol 4 write token kept exclusively in Rust memory.
    pub async fn post_write(path: String, body_json: String) -> WriteHttpReply {
        http_write::post_write(path, body_json).await
    }

    /// Opens a registered worktree in Terminal or the configured macOS `.app` editor.
    pub async fn open_worktree(
        repository_id: String,
        worktree_id: String,
        target: String,
    ) -> NativeActionResult {
        worktree::open_worktree(repository_id, worktree_id, target).await
    }

    /// Opens a native `.app` picker and persists the selected editor app.
    pub async fn choose_editor() -> NativeActionResult {
        worktree::choose_editor().await
    }

    /// Snapshot the owner's selected files immediately; return only RH-owned content descriptors.
    pub async fn choose_attachments(title: String, button_label: String) -> NativeActionResult {
        worktree::choose_attachments(title, button_label).await
    }

    /// Opens a native folder picker and returns the path of the chosen repository.
    pub async fn choose_repository(title: String, button_label: String) -> NativeActionResult {
        worktree::choose_repository(title, button_label).await
    }

    /// Updates the macOS Dock icon badge (`""` clears; `"3"` or `"?"` sets).
    pub async fn set_dock_badge(label: String) {
        macos::set_dock_badge(label).await;
    }

    /// Prompts for a `.svg` save path and writes UTF-8 SVG markup to disk.
    pub async fn save_svg_file(default_name: String, svg_content: String) -> NativeActionResult {
        worktree::save_svg_file(default_name, svg_content).await
    }

    /// Validates a `repo-harness://console/#<fragment>` deep link and returns its
    /// fragment, or `null` if malformed.
    pub fn parse_deep_link(url: String) -> Option<String> {
        contract::parse_deep_link(&url)
    }

    /// Computes lowercase hex SHA-256 of UTF-8 input.
    pub fn sha256_hex(input: String) -> String {
        let digest = Sha256::digest(input.as_bytes());
        let mut out = String::with_capacity(64);
        for byte in digest {
            out.push_str(&format!("{byte:02x}"));
        }
        out
    }

    /// Generates a fresh random UUID v4 string for `request_id` write envelopes.
    pub fn random_uuid() -> String {
        uuid::Uuid::new_v4().to_string()
    }
}
