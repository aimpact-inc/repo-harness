#[cfg(target_os = "macos")]
pub async fn set_dock_badge(label: String) {
    use nsh_core::prelude::run_on_main_thread;
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    use objc2_foundation::NSString;

    let _ = run_on_main_thread(move || {
        if let Some(mtm) = MainThreadMarker::new() {
            let app = NSApplication::sharedApplication(mtm);
            let tile = app.dockTile();
            if label.is_empty() {
                tile.setBadgeLabel(None);
            } else {
                let ns_label = NSString::from_str(&label);
                tile.setBadgeLabel(Some(&ns_label));
            }
        }
    })
    .await;
}

#[cfg(not(target_os = "macos"))]
pub async fn set_dock_badge(_label: String) {}
