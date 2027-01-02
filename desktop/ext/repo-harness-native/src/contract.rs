use serde::Deserialize;
use serde_json::Value;
#[cfg(any(unix, test))]
use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

pub const SUPPORTED_PROTOCOL: u32 = 4;
pub const OPERATOR_SERVICE: &str = "repo-harness-operator";
pub const DEEP_LINK_FRAGMENT_MAX_CHARS: usize = 2_048;
#[cfg(test)]
const DEV_ACTIVITY_PROJECTION: &str = "repo-harness.dev-activity.v2";

pub const CLI_NOT_FOUND: &str = "cli_not_found";
pub const CLI_NOT_FOUND_ACTION: &str = "Reinstall Repo Harness Desktop, then reopen the app.";
pub const CLI_NOT_FOUND_DETAIL: &str = "The bundled CLI or its runtime is missing.";

#[cfg(unix)]
pub type RhEnvironment = HashMap<String, String>;

#[cfg(windows)]
#[derive(Clone)]
pub struct RhEnvironment;

#[cfg(any(not(debug_assertions), test))]
fn bundled_cli(exe: &Path) -> io::Result<(PathBuf, PathBuf)> {
    let dir = exe.parent().ok_or(io::ErrorKind::NotFound)?;
    #[cfg(target_os = "macos")]
    let dir = dir.parent().ok_or(io::ErrorKind::NotFound)?.join("Resources");
    let root = dir.join("rh");
    let bun = root.join("bin").join(format!("bun{}", std::env::consts::EXE_SUFFIX));
    let entry = root.join("desktop/cli.ts");
    if !bun.is_file() || !entry.is_file() {
        return Err(io::ErrorKind::NotFound.into());
    }
    Ok((bun, entry))
}

/// NSH may compile the development extension in a generated crate directory,
/// instead of running Cargo in its source tree. Only debug builds may resolve
/// the source checkout from the app's working directory.
#[cfg(debug_assertions)]
fn debug_cli_entry(manifest_dir: &Path, cwd: &Path) -> io::Result<PathBuf> {
    let candidates = [
        manifest_dir.join("../../cli.ts"),
        cwd.join("cli.ts"),
        cwd.join("desktop/cli.ts"),
    ];
    candidates.into_iter().find(|entry| entry.is_file()
        && entry.parent().is_some_and(|desktop| desktop.join("nsh.json").is_file()
            && desktop.parent().is_some_and(|root| root.join("src/cli/index.ts").is_file())))
        .ok_or_else(|| io::ErrorKind::NotFound.into())
}

fn bundled_command(env: &RhEnvironment, installer: bool) -> io::Result<Command> {
    #[cfg(not(debug_assertions))]
    let (bun, entry) = bundled_cli(&std::env::current_exe()?)?;
    #[cfg(debug_assertions)]
    let (bun, entry) = (PathBuf::from("bun"), debug_cli_entry(
        Path::new(env!("CARGO_MANIFEST_DIR")), &std::env::current_dir()?)?);
    command_for_cli(env, &bun, &entry, installer)
}

fn command_for_cli(env: &RhEnvironment, bun: &Path, entry: &Path, installer: bool) -> io::Result<Command> {
    let mut cmd = Command::new(&bun);
    #[cfg(unix)]
    cmd.env_clear().envs(env.iter());
    #[cfg(windows)]
    let _ = env;
    #[cfg(not(debug_assertions))]
    {
        #[cfg(unix)]
        let path = env.get("PATH").map(String::as_str).unwrap_or_default();
        #[cfg(windows)]
        let path = std::env::var_os("PATH").unwrap_or_default();
        let paths = bun.parent().map(Path::to_path_buf).into_iter().chain(std::env::split_paths(&path));
        cmd.env("PATH", std::env::join_paths(paths).map_err(io::Error::other)?);
    }
    cmd.args(["--smol", "--no-env-file", "--no-install", if cfg!(windows) { "--config=NUL" } else { "--config=/dev/null" }]);
    let script = if installer {
        entry.parent().and_then(Path::parent).ok_or(io::ErrorKind::NotFound)?.join("src/cli/index.ts")
    } else { entry.to_path_buf() };
    if !script.is_file() { return Err(io::ErrorKind::NotFound.into()); }
    cmd.arg(script);
    Ok(cmd)
}

pub fn rh_command(env: &RhEnvironment) -> io::Result<Command> {
    bundled_command(env, false)
}

/// Exactly the bundled installer, never an executable or argument supplied by TSX.
pub fn clean_install_command(env: &RhEnvironment) -> io::Result<Command> {
    finish_clean_install_command(bundled_command(env, true)?, env)
}

fn finish_clean_install_command(mut cmd: Command, env: &RhEnvironment) -> io::Result<Command> {
    cmd.args(["install", "--clean-reinstall", "--no-external-skills", "--json"]);
    #[cfg(unix)]
    let home = env.get("HOME").map(PathBuf::from);
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let home = home.filter(|path| path.is_absolute()).ok_or(io::ErrorKind::NotFound)?;
    cmd.current_dir(home);
    Ok(cmd)
}

#[cfg(unix)]
pub fn login_shell_command(marker: &str) -> String {
    format!("printf '%s' '{marker}'; /usr/bin/env -0; printf '%s' '{marker}'")
}

#[cfg(any(unix, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoginShellParse {
    Complete(HashMap<String, String>),
    Incomplete,
    Invalid(&'static str),
}

#[cfg(any(unix, test))]
pub fn parse_login_shell_output(stdout: &str, marker: &str) -> LoginShellParse {
    let Some(start) = stdout.find(marker) else {
        return LoginShellParse::Incomplete;
    };
    let rest = &stdout[start + marker.len()..];
    let Some(end) = rest.find(marker) else {
        return LoginShellParse::Incomplete;
    };
    let slice = &rest[..end];
    let mut env = HashMap::new();
    for entry in slice.split('\0') {
        if entry.is_empty() {
            continue;
        }
        let Some(eq) = entry.find('=') else {
            return LoginShellParse::Invalid("login_shell_output_invalid");
        };
        if eq == 0 {
            return LoginShellParse::Invalid("login_shell_output_invalid");
        }
        let key = &entry[..eq];
        let val = &entry[eq + 1..];
        env.insert(key.to_owned(), val.to_owned());
    }
    LoginShellParse::Complete(env)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeHandshake {
    pub url: String,
    pub write_token: String,
    pub protocol: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawServeHandshake {
    url: String,
    write_token: String,
    protocol: u32,
}

pub fn parse_serve_url(url: &str) -> Option<String> {
    let port_str = url.strip_prefix("http://127.0.0.1:")?;
    if port_str.is_empty() || port_str.len() > 5 || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port_str.parse().ok()?;
    if port >= 1 {
        Some(url.to_owned())
    } else {
        None
    }
}

pub fn is_valid_write_token(token: &str) -> bool {
    !token.is_empty()
        && !token.contains(',')
        && !token.chars().any(char::is_whitespace)
}

pub fn parse_serve_handshake(line: &str) -> Option<ServeHandshake> {
    let parsed: RawServeHandshake = serde_json::from_str(line.trim_end_matches(['\r', '\n'])).ok()?;
    if parsed.protocol != SUPPORTED_PROTOCOL {
        return None;
    }
    let url = parse_serve_url(&parsed.url)?;
    if !is_valid_write_token(&parsed.write_token) {
        return None;
    }
    Some(ServeHandshake {
        url,
        write_token: parsed.write_token,
        protocol: parsed.protocol,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealthCheck {
    Supported { version: String },
    ServerOlder { protocol: i64, version: Option<String> },
    ServerNewer { protocol: i64, version: Option<String> },
    Invalid,
}

pub fn check_health(body: &Value) -> HealthCheck {
    let Some(obj) = body.as_object() else {
        return HealthCheck::Invalid;
    };
    if obj.get("ok").and_then(Value::as_bool) != Some(true) {
        return HealthCheck::Invalid;
    }
    if obj.get("service").and_then(Value::as_str) != Some(OPERATOR_SERVICE) {
        return HealthCheck::Invalid;
    }
    let Some(proto_val) = obj.get("protocol") else {
        return HealthCheck::Invalid;
    };
    let Some(protocol) = proto_val.as_i64() else {
        return HealthCheck::Invalid;
    };
    let version = obj.get("version").and_then(Value::as_str).map(str::to_owned);
    if protocol == i64::from(SUPPORTED_PROTOCOL) {
        match version {
            Some(v) => HealthCheck::Supported { version: v },
            None => HealthCheck::Invalid,
        }
    } else if protocol < i64::from(SUPPORTED_PROTOCOL) {
        HealthCheck::ServerOlder { protocol, version }
    } else {
        HealthCheck::ServerNewer { protocol, version }
    }
}

/// Parses `repo-harness://console/#<fragment>` rejecting credentials, ports,
/// non-empty/non-`/` paths, queries (including bare `?`), and oversized fragments.
pub fn parse_deep_link(raw: &str) -> Option<String> {
    let rest = raw.strip_prefix("repo-harness://")?;
    let (authority_and_path, fragment) = match rest.split_once('#') {
        Some((before, frag)) => (before, frag),
        None => (rest, ""),
    };
    if authority_and_path.contains('?') {
        return None;
    }
    let (authority, path) = match authority_and_path.split_once('/') {
        Some((auth, tail)) => (auth, Some(tail)),
        None => (authority_and_path, None),
    };
    if authority != "console" {
        return None;
    }
    if let Some(p) = path {
        if !p.is_empty() {
            return None;
        }
    }
    if fragment.chars().count() > DEEP_LINK_FRAGMENT_MAX_CHARS {
        return None;
    }
    Some(fragment.to_owned())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenTarget {
    Terminal,
    Editor,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenWorktreeRequest {
    pub repository_id: String,
    pub worktree_id: String,
    pub target: OpenTarget,
}

pub fn is_valid_repository_id(id: &str) -> bool {
    id.strip_prefix("repo_")
        .is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

pub fn is_valid_worktree_id(id: &str) -> bool {
    id.strip_prefix("wt_")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

pub fn decode_open_worktree_request(
    repository_id: &str,
    worktree_id: &str,
    target: &str,
) -> Option<OpenWorktreeRequest> {
    if !is_valid_repository_id(repository_id) || !is_valid_worktree_id(worktree_id) {
        return None;
    }
    let parsed_target = match target {
        "terminal" => OpenTarget::Terminal,
        "editor" => OpenTarget::Editor,
        _ => return None,
    };
    Some(OpenWorktreeRequest {
        repository_id: repository_id.to_owned(),
        worktree_id: worktree_id.to_owned(),
        target: parsed_target,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawWorktreePathOutput {
    protocol: u32,
    kind: String,
    repository_id: String,
    worktree_id: String,
    path: String,
}

pub fn decode_worktree_path_output(stdout: &str, request: &OpenWorktreeRequest) -> Option<String> {
    let output: RawWorktreePathOutput = serde_json::from_str(stdout.trim()).ok()?;
    if output.protocol != 1 || output.kind != "operator_worktree_path" {
        return None;
    }
    if output.repository_id != request.repository_id || output.worktree_id != request.worktree_id {
        return None;
    }
    if !Path::new(&output.path).is_absolute() {
        return None;
    }
    Some(output.path)
}

pub fn decode_cli_error_code(stderr: &str) -> Option<String> {
    let val: Value = serde_json::from_str(stderr.trim()).ok()?;
    let err = val.get("error")?.as_object()?;
    err.get("code")?.as_str().map(str::to_owned)
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttentionItem {
    pub key: String,
    pub summary: String,
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttentionRead {
    Count(Vec<AttentionItem>),
    Unknown,
    Invalid,
}

#[cfg(test)]
pub fn decode_attention(body: &Value) -> AttentionRead {
    let Some(obj) = body.as_object() else {
        return AttentionRead::Invalid;
    };
    if obj.get("projection_version").and_then(Value::as_str) != Some(DEV_ACTIVITY_PROJECTION) {
        return AttentionRead::Invalid;
    }
    let Some(rows) = obj.get("attention").and_then(Value::as_array) else {
        return AttentionRead::Invalid;
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(row_obj) = row.as_object() else {
            return AttentionRead::Invalid;
        };
        let Some(kind) = row_obj.get("kind").and_then(Value::as_str) else {
            return AttentionRead::Invalid;
        };
        let Some(subject_id) = row_obj.get("subject_id").and_then(Value::as_str) else {
            return AttentionRead::Invalid;
        };
        let Some(summary) = row_obj.get("summary").and_then(Value::as_str) else {
            return AttentionRead::Invalid;
        };
        let key = serde_json::to_string(&(kind, subject_id)).unwrap_or_default();
        items.push(AttentionItem {
            key,
            summary: summary.to_owned(),
        });
    }
    match obj.get("status").and_then(Value::as_str) {
        Some("ready") | Some("partial") => AttentionRead::Count(items),
        Some("unavailable") => AttentionRead::Unknown,
        _ => AttentionRead::Invalid,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn login_shell_output_ignores_noise_outside_markers_and_rejects_bad_entries() {
        let marker = "m-123";
        assert_eq!(parse_login_shell_output("hello", marker), LoginShellParse::Incomplete);
        assert_eq!(parse_login_shell_output("m-123PATH=/bin", marker), LoginShellParse::Incomplete);

        let good = format!("rc chatter\n{marker}PATH=/usr/local/bin\0SHELL=/bin/zsh\0{marker}trailing");
        match parse_login_shell_output(&good, marker) {
            LoginShellParse::Complete(map) => {
                assert_eq!(map.get("PATH").map(String::as_str), Some("/usr/local/bin"));
                assert_eq!(map.get("SHELL").map(String::as_str), Some("/bin/zsh"));
            }
            other => panic!("unexpected parse: {other:?}"),
        }

        let bad = format!("{marker}BROKEN_ENTRY\0{marker}");
        assert_eq!(parse_login_shell_output(&bad, marker), LoginShellParse::Invalid("login_shell_output_invalid"));
    }

    #[cfg(unix)]
    #[test]
    fn clean_repair_command_uses_only_the_bundled_installer_and_fixed_arguments() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        #[cfg(target_os = "macos")]
        let (exe, root) = (fixture.join("Contents/MacOS/host"), fixture.join("Contents/Resources/rh"));
        #[cfg(not(target_os = "macos"))]
        let (exe, root) = (fixture.join("host"), fixture.join("rh"));
        for relative in ["bin/bun", "desktop/cli.ts", "src/cli/index.ts"] {
            let path = root.join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let env = RhEnvironment::from([("HOME".to_owned(), "/fixture-home".to_owned())]);
        let (bun, entry) = bundled_cli(&exe).unwrap();
        let command = finish_clean_install_command(command_for_cli(&env, &bun, &entry, true).unwrap(), &env).unwrap();
        let args = command.get_args().collect::<Vec<_>>();
        let tail = &args[args.len()-5..];
        assert_eq!(command.get_program(), bun.as_os_str());
        assert_eq!(Path::new(tail[0]), root.join("src/cli/index.ts"));
        assert_eq!(tail[1].to_str(), Some("install"));
        assert_eq!(tail[2].to_str(), Some("--clean-reinstall"));
        assert_eq!(tail[3].to_str(), Some("--no-external-skills"));
        assert_eq!(tail[4].to_str(), Some("--json"));
        assert_eq!(command.get_current_dir(), Some(Path::new("/fixture-home")));
        std::fs::remove_file(root.join("src/cli/index.ts")).unwrap();
        assert_eq!(command_for_cli(&env, &bun, &entry, true).unwrap_err().kind(), io::ErrorKind::NotFound);
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[cfg(debug_assertions)]
    #[test]
    fn debug_source_entry_handles_nsh_generated_crate_without_accepting_an_unrelated_cli() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let source = fixture.join("source");
        let generated = fixture.join("nsh-generated/ext/repo-harness-native");
        let desktop = source.join("desktop");
        for path in [desktop.join("cli.ts"), desktop.join("nsh.json"), source.join("src/cli/index.ts")] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        assert_eq!(debug_cli_entry(&generated, &desktop).unwrap(), desktop.join("cli.ts"));
        assert_eq!(debug_cli_entry(&generated, &source).unwrap(), desktop.join("cli.ts"));
        assert_eq!(debug_cli_entry(&generated, &fixture).unwrap_err().kind(), io::ErrorKind::NotFound);
        std::fs::remove_file(source.join("src/cli/index.ts")).unwrap();
        assert_eq!(debug_cli_entry(&generated, &desktop).unwrap_err().kind(), io::ErrorKind::NotFound);
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn missing_bundle_refuses_a_cli_from_path() {
        let exe = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()).join("bin/host");
        assert_eq!(bundled_cli(&exe).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn handshake_requires_exact_protocol_4_loopback_and_clean_token() {
        let valid = r#"{"url":"http://127.0.0.1:43210","write_token":"abc_DEF-123","protocol":4}"#;
        let hs = parse_serve_handshake(valid).expect("valid handshake");
        assert_eq!(hs.url, "http://127.0.0.1:43210");
        assert_eq!(hs.write_token, "abc_DEF-123");
        assert_eq!(hs.protocol, 4);

        assert!(parse_serve_handshake(r#"{"url":"http://127.0.0.1:43210","write_token":"abc","protocol":3}"#).is_none());
        assert!(parse_serve_handshake(r#"{"url":"http://localhost:43210","write_token":"abc","protocol":4}"#).is_none());
        assert!(parse_serve_handshake(r#"{"url":"http://127.0.0.1:0","write_token":"abc","protocol":4}"#).is_none());
        assert!(parse_serve_handshake(r#"{"url":"http://127.0.0.1:43210","write_token":"a,b","protocol":4}"#).is_none());
        assert!(parse_serve_handshake(r#"{"url":"http://127.0.0.1:43210","write_token":"a b","protocol":4}"#).is_none());
        assert!(parse_serve_handshake(r#"{"url":"http://127.0.0.1:43210","write_token":"abc","protocol":4,"extra":1}"#).is_none());
        assert!(parse_serve_handshake("http://127.0.0.1:43210").is_none());
    }

    #[test]
    fn health_check_enforces_exact_protocol_4() {
        assert_eq!(
            check_health(&json!({"ok": true, "service": "repo-harness-operator", "protocol": 4, "version": "0.38.4"})),
            HealthCheck::Supported { version: "0.38.4".to_owned() }
        );
        assert_eq!(
            check_health(&json!({"ok": true, "service": "repo-harness-operator", "protocol": 3, "version": "0.37.0"})),
            HealthCheck::ServerOlder { protocol: 3, version: Some("0.37.0".to_owned()) }
        );
        assert_eq!(
            check_health(&json!({"ok": true, "service": "repo-harness-operator", "protocol": 5, "version": "0.39.0"})),
            HealthCheck::ServerNewer { protocol: 5, version: Some("0.39.0".to_owned()) }
        );
        assert_eq!(check_health(&json!({"ok": true, "service": "other", "protocol": 4})), HealthCheck::Invalid);
    }

    #[test]
    fn deep_link_accepts_only_console_fragment_without_query_credentials_or_path() {
        assert_eq!(parse_deep_link("repo-harness://console/#workspace=board"), Some("workspace=board".to_owned()));
        assert_eq!(parse_deep_link("repo-harness://console#overview"), Some("overview".to_owned()));
        assert_eq!(parse_deep_link("repo-harness://console"), Some(String::new()));
        assert_eq!(parse_deep_link("repo-harness://console/?#a"), None);
        assert_eq!(parse_deep_link("repo-harness://console?foo=1#a"), None);
        assert_eq!(parse_deep_link("repo-harness://user@console/#a"), None);
        assert_eq!(parse_deep_link("repo-harness://console:8080/#a"), None);
        assert_eq!(parse_deep_link("repo-harness://console/extra#a"), None);
        assert_eq!(parse_deep_link("https://console/#a"), None);
        let too_long = format!("repo-harness://console/#{}", "x".repeat(DEEP_LINK_FRAGMENT_MAX_CHARS + 1));
        assert_eq!(parse_deep_link(&too_long), None);
    }

    #[test]
    fn worktree_decoders_validate_ids_and_absolute_paths() {
        let repo = "repo_0123456789abcdef";
        let wt = format!("wt_{}", "a".repeat(64));
        let req = decode_open_worktree_request(repo, &wt, "editor").expect("valid open request");
        assert!(decode_open_worktree_request("repo_xyz", &wt, "editor").is_none());
        assert!(decode_open_worktree_request(repo, &wt, "finder").is_none());

        #[cfg(unix)]
        let absolute_path = "/tmp/wt-1";
        #[cfg(windows)]
        let absolute_path = "C:/tmp/wt-1";
        let valid_out = json!({
            "protocol": 1,
            "kind": "operator_worktree_path",
            "repository_id": repo,
            "worktree_id": wt,
            "path": absolute_path
        }).to_string();
        assert_eq!(decode_worktree_path_output(&valid_out, &req), Some(absolute_path.to_owned()));

        let rel_out = json!({
            "protocol": 1,
            "kind": "operator_worktree_path",
            "repository_id": repo,
            "worktree_id": wt,
            "path": "relative/wt-1"
        }).to_string();
        assert_eq!(decode_worktree_path_output(&rel_out, &req), None);
    }

    #[test]
    fn attention_decoder_matches_dev_activity_v2() {
        let ready = json!({
            "projection_version": "repo-harness.dev-activity.v2",
            "status": "ready",
            "attention": [{"kind": "review", "subject_id": "pr-1", "summary": "Needs review"}]
        });
        assert_eq!(
            decode_attention(&ready),
            AttentionRead::Count(vec![AttentionItem {
                key: r#"["review","pr-1"]"#.to_owned(),
                summary: "Needs review".to_owned(),
            }])
        );
        let unavail = json!({
            "projection_version": "repo-harness.dev-activity.v2",
            "status": "unavailable",
            "attention": []
        });
        assert_eq!(decode_attention(&unavail), AttentionRead::Unknown);
    }
}
