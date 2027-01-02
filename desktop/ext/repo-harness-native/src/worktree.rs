use crate::async_bridge::run_blocking;
use crate::contract::{
    CLI_NOT_FOUND, CLI_NOT_FOUND_ACTION, CLI_NOT_FOUND_DETAIL, OpenTarget, OpenWorktreeRequest,
    RhEnvironment, decode_cli_error_code, decode_open_worktree_request, decode_worktree_path_output,
    rh_command,
};
use crate::state::{ChildProcess, runtime};
use nsh_core::prelude::{data_dir, file_dialog, FileFilter, JsObject};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use sha2::{Digest, Sha256};
#[cfg(target_os = "linux")]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const WORKTREE_PATH_TIMEOUT: Duration = Duration::from_secs(10);
const OUTPUT_MAX_CHARS: usize = 16_384;
#[cfg(target_os = "macos")]
const TERMINAL_APP: &str = "Terminal";
#[cfg(windows)]
const TERMINAL_APP: &str = "wt.exe";
#[cfg(target_os = "linux")]
const TERMINAL_APP: &str = "x-terminal-emulator";

#[cfg(target_os = "macos")]
const EDITOR_PATH_DESCRIPTION: &str = "an .app bundle";
#[cfg(windows)]
const EDITOR_PATH_DESCRIPTION: &str = "an .exe file";
#[cfg(target_os = "linux")]
const EDITOR_PATH_DESCRIPTION: &str = "an executable file";
#[cfg(not(target_os = "macos"))]
const CHOOSE_EDITOR_REPAIR: &str = "Choose another editor with Repo Harness > Choose Editor…, then try again.";

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct NativeActionResult {
    pub ok: bool,
    pub cancelled: bool,
    pub code: Option<String>,
    pub next_action: Option<String>,
    pub detail: Option<String>,
    pub value: Option<String>,
}

impl NativeActionResult {
    fn success(value: Option<String>) -> Self {
        Self {
            ok: true,
            cancelled: false,
            code: None,
            next_action: None,
            detail: None,
            value,
        }
    }

    fn cancelled() -> Self {
        Self {
            ok: false,
            cancelled: true,
            code: None,
            next_action: None,
            detail: None,
            value: None,
        }
    }

    fn err(code: &str, next_action: &str, detail: impl Into<String>) -> Self {
        Self {
            ok: false,
            cancelled: false,
            code: Some(code.to_owned()),
            next_action: Some(next_action.to_owned()),
            detail: Some(detail.into()),
            value: None,
        }
    }
}

fn preferences_file_path() -> Result<PathBuf, NativeActionResult> {
    data_dir()
        .map(|dir| dir.join("preferences.json"))
        .ok_or_else(|| {
            NativeActionResult::err(
                "open_failed",
                "Reopen the app or check application support directory permissions.",
                "Application data directory is unavailable.",
            )
        })
}

#[cfg(target_os = "macos")]
fn valid_editor_path(path: &str) -> bool {
    path.starts_with('/') && path.ends_with(".app")
}

#[cfg(windows)]
fn valid_editor_path(path: &str) -> bool {
    let path = Path::new(path);
    path.is_absolute() && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
}

#[cfg(target_os = "linux")]
fn valid_editor_path(path: &str) -> bool {
    let path = Path::new(path);
    path.is_absolute()
        && path.metadata().is_ok_and(|metadata| {
            metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
        })
}

fn read_editor_preference(file: &Path) -> Result<Option<String>, NativeActionResult> {
    let text = match std::fs::read_to_string(file) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(NativeActionResult::err(
                "open_failed",
                &format!(
                    "Fix or delete {}, or use Repo Harness > Choose Editor….",
                    file.display()
                ),
                format!("{}: {err}", file.display()),
            ))
        }
    };

    let parsed: Value = serde_json::from_str(&text).map_err(|_| {
        NativeActionResult::err(
            "open_failed",
            &format!(
                "Fix or delete {}, or use Repo Harness > Choose Editor….",
                file.display()
            ),
            format!("{}: the file is not JSON", file.display()),
        )
    })?;

    let editor = parsed.as_object().and_then(|o| o.get("editor_app")).and_then(Value::as_str);
    match editor {
        Some(path) if valid_editor_path(path) => Ok(Some(path.to_owned())),
        _ => Err(NativeActionResult::err(
            "open_failed",
            &format!(
                "Fix or delete {}, or use Repo Harness > Choose Editor….",
                file.display()
            ),
            format!(
                "{}: editor_app is not the absolute path of {EDITOR_PATH_DESCRIPTION}",
                file.display()
            ),
        )),
    }
}

fn write_editor_preference(file: &Path, editor_path: &str) -> Result<(), NativeActionResult> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|err| {
            NativeActionResult::err(
                "open_failed",
                "Check write permissions in the application data directory.",
                format!("{}: {err}", parent.display()),
            )
        })?;
    }
    let body = format!("{}\n", json!({ "editor_app": editor_path }));
    std::fs::write(file, body).map_err(|err| {
        NativeActionResult::err(
            "open_failed",
            "Check write permissions in the application data directory.",
            format!("{}: {err}", file.display()),
        )
    })
}

pub async fn choose_editor() -> NativeActionResult {
    let pref_file = match preferences_file_path() {
        Ok(p) => p,
        Err(err) => return err,
    };

    let dialog = file_dialog().title("Choose Editor").button_label("Choose");
    #[cfg(target_os = "macos")]
    let dialog = dialog.directory("/Applications").filter(FileFilter::new("Applications", ["app"]));
    #[cfg(windows)]
    let dialog = dialog.directory(r"C:\Program Files").filter(FileFilter::new("Executables", ["exe"]));
    let picked = dialog.open_file().await;

    let path = match picked {
        Ok(Some(path)) => path.to_string_lossy().into_owned(),
        Ok(None) => return NativeActionResult::cancelled(),
        Err(err) => {
            return NativeActionResult::err(
                "open_failed",
                "Try choosing an editor application again.",
                err,
            )
        }
    };

    #[cfg(not(target_os = "macos"))]
    if !valid_editor_path(&path) {
        return NativeActionResult::err(
            "open_failed",
            CHOOSE_EDITOR_REPAIR,
            format!("The selected path must be the absolute path of {EDITOR_PATH_DESCRIPTION}."),
        );
    }

    match write_editor_preference(&pref_file, &path) {
        Ok(()) => NativeActionResult::success(Some(path)),
        Err(err) => err,
    }
}

const PM_ATTACHMENT_MAX: u64 = 20 * 1024 * 1024;
const PM_ATTACHMENT_TOTAL: u64 = 40 * 1024 * 1024;

fn attachment_root(env: &RhEnvironment) -> io::Result<PathBuf> {
    #[cfg(unix)]
    let (configured, home) = (env.get("REPO_HARNESS_HOME").map(PathBuf::from), env.get("HOME").or_else(||env.get("USERPROFILE")).map(PathBuf::from));
    #[cfg(windows)]
    let (configured, home) = (std::env::var_os("REPO_HARNESS_HOME").map(PathBuf::from), std::env::var_os("HOME").or_else(||std::env::var_os("USERPROFILE")).map(PathBuf::from));
    let base=configured.or_else(||home.map(|path|path.join(".repo-harness"))).filter(|path|path.is_absolute()).ok_or(io::ErrorKind::NotFound)?;
    Ok(base.join("mailbox").join("pm-attachments"))
}

fn private_directory(path:&Path) -> io::Result<()> {
    let mut builder=std::fs::DirBuilder::new();
    #[cfg(unix)] { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
    match builder.create(path) {
        Ok(())=>Ok(()),
        Err(e) if e.kind()==io::ErrorKind::AlreadyExists && std::fs::symlink_metadata(path)?.file_type().is_dir()=>Ok(()),
        Err(e)=>Err(e),
    }
}

fn snapshot_attachments(root:&Path, paths:&[PathBuf]) -> io::Result<Vec<Value>> {
    if paths.is_empty() || paths.len()>8 {return Err(io::ErrorKind::InvalidInput.into());}
    private_directory(root)?;
    let mut output=Vec::new();let mut created=Vec::new();let mut total=0;
    let result=(|| {
        for path in paths {
            let name=path.file_name().and_then(|name|name.to_str()).filter(|name|!name.is_empty() && name.encode_utf16().count()<=255 && !name.chars().any(|c|c.is_control()||c=='/'||c=='\\')).ok_or(io::ErrorKind::InvalidInput)?;
            let extension=path.extension().and_then(|value|value.to_str()).ok_or(io::ErrorKind::InvalidInput)?.to_ascii_lowercase();
            let image=matches!(extension.as_str(),"png"|"jpg"|"jpeg"|"gif"|"webp");
            if !image && !matches!(extension.as_str(),"txt"|"md"|"pdf"|"doc"|"docx"|"csv"|"xls"|"xlsx"|"json"|"html"|"xml"|"ppt"|"pptx") {return Err(io::ErrorKind::InvalidInput.into());}
            if !std::fs::metadata(path)?.is_file(){return Err(io::ErrorKind::InvalidInput.into());}
            let mut source=std::fs::OpenOptions::new();source.read(true);
            #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;source.custom_flags(libc::O_NONBLOCK);}
            let mut file=source.open(path)?;
            let before=file.metadata()?;
            if !before.is_file(){return Err(io::ErrorKind::InvalidInput.into());}
            let max=PM_ATTACHMENT_MAX;
            let mut bytes=Vec::new();(&mut file).take(max+1).read_to_end(&mut bytes)?;
            let after=file.metadata()?;
            if before.len()!=after.len()||before.modified()?!=after.modified()?{return Err(io::ErrorKind::InvalidData.into());}
            let size=bytes.len() as u64;total+=size;
            if size==0 || size>max || total>PM_ATTACHMENT_TOTAL {return Err(io::ErrorKind::InvalidInput.into());}
            let id=uuid::Uuid::new_v4().to_string();let dir=root.join(&id);
            // A fresh UUID owns exactly one local snapshot; never overwrite an existing file.
            let mut owned=std::fs::DirBuilder::new();
            #[cfg(unix)] {use std::os::unix::fs::DirBuilderExt;owned.mode(0o700);}
            owned.create(&dir)?;created.push(dir.clone());
            let dest=dir.join(format!("file.{extension}"));
            let mut opts=std::fs::OpenOptions::new();opts.write(true).create_new(true);
            #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;opts.mode(0o600);}
            let mut copied=opts.open(&dest)?;copied.write_all(&bytes)?;copied.sync_all()?;drop(copied);
            let mut permissions=std::fs::metadata(&dest)?.permissions();permissions.set_readonly(true);std::fs::set_permissions(&dest,permissions)?;
            let digest=Sha256::digest(&bytes);let hash=digest.iter().map(|byte|format!("{byte:02x}")).collect::<String>();
            output.push(json!({"id":id,"name":name,"bytes":size,"sha256":format!("sha256:{hash}")}));
        }
        Ok(output)
    })();
    if result.is_err(){for dir in created {if let Ok(entries)=std::fs::read_dir(&dir){for entry in entries.flatten(){
        #[cfg(windows)] {if let Ok(metadata)=entry.metadata(){let mut p=metadata.permissions();p.set_readonly(false);let _=std::fs::set_permissions(entry.path(),p);}}
        let _=std::fs::remove_file(entry.path());
    }}let _=std::fs::remove_dir(dir);}}
    result
}

pub async fn choose_attachments(title: String, button_label: String) -> NativeActionResult {
    let paths=match file_dialog().title(title).button_label(button_label).open_files().await {
        Ok(paths) if paths.is_empty()=>return NativeActionResult::cancelled(),
        Ok(paths)=>paths,
        Err(err)=>return NativeActionResult::err("open_failed","Choose the files again.",err),
    };
    let Some(env)=runtime().lock().unwrap_or_else(|e|e.into_inner()).rh_environment.clone() else {
        return NativeActionResult::err("server_unavailable","Wait for startup to complete.","Runtime environment unavailable.");
    };
    match run_blocking(move || {
        let root=attachment_root(&env)?;
        snapshot_attachments(&root,&paths).and_then(|value|serde_json::to_string(&value).map_err(io::Error::other))
    }).await {
        Ok(value)=>NativeActionResult::success(Some(value)),
        Err(_)=>NativeActionResult::err("attachment_unavailable","Choose up to eight supported files within the attachment limits.","The selected files could not be safely copied."),
    }
}

pub async fn choose_repository(title: String, button_label: String) -> NativeActionResult {
    match file_dialog().title(title).button_label(button_label).open_folder().await {
        Ok(Some(path)) => NativeActionResult::success(Some(path.to_string_lossy().into_owned())),
        Ok(None) => NativeActionResult::cancelled(),
        Err(err) => NativeActionResult::err("open_failed", "Try choosing the folder again.", err),
    }
}

pub async fn save_svg_file(default_name: String, svg_content: String) -> NativeActionResult {
    let file_name = if default_name.trim().is_empty() {
        "architecture-map.svg".to_owned()
    } else {
        default_name
    };
    let picked = file_dialog()
        .file_name(file_name)
        .filter(FileFilter::new("SVG", ["svg"]))
        .save_file()
        .await;

    let dest = match picked {
        Ok(Some(path)) => path,
        Ok(None) => return NativeActionResult::cancelled(),
        Err(err) => {
            return NativeActionResult::err(
                "save_failed",
                "Choose a writable destination path and try exporting again.",
                err,
            )
        }
    };

    match std::fs::write(&dest, svg_content.as_bytes()) {
        Ok(()) => NativeActionResult::success(Some(dest.to_string_lossy().into_owned())),
        Err(err) => NativeActionResult::err(
            "save_failed",
            "Check folder write permissions and try exporting again.",
            format!("{}: {err}", dest.display()),
        ),
    }
}

struct CmdOutput {
    code: Option<i32>,
    timed_out: bool,
    stdout: String,
    stderr: String,
}

fn run_bounded_command(cmd: &mut Command, timeout: Duration) -> io::Result<CmdOutput> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let (mut child, process) = ChildProcess::spawn(cmd)?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (done_tx, done_rx) = mpsc::channel::<std::io::Result<std::process::ExitStatus>>();
    let stdout_handle = std::thread::spawn(move || read_capped(stdout));
    let stderr_handle = std::thread::spawn(move || read_capped(stderr));
    let wait_handle = std::thread::spawn(move || {
        let res = child.wait();
        let _ = done_tx.send(res);
    });

    let mut timed_out = false;
    let status = match done_rx.recv_timeout(timeout) {
        Ok(res) => Some(res?),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            timed_out = true;
            process.kill();
            let _ = done_rx.recv_timeout(Duration::from_secs(2));
            None
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => None,
    };
    #[cfg(windows)]
    drop(process); // Close the job before joining readers whose pipes may be held by descendants.
    let _ = wait_handle.join();
    let stdout_str = stdout_handle.join().unwrap_or_default();
    let stderr_str = stderr_handle.join().unwrap_or_default();

    Ok(CmdOutput {
        code: status.and_then(|s| s.code()),
        timed_out,
        stdout: stdout_str,
        stderr: stderr_str,
    })
}

fn read_capped<R: Read>(stream: Option<R>) -> String {
    let Some(mut reader) = stream else {
        return String::new();
    };
    let mut out = String::new();
    let mut buf = [0u8; 2048];
    let deadline = Instant::now() + WORKTREE_PATH_TIMEOUT + Duration::from_secs(2);
    loop {
        if Instant::now() >= deadline {
            break;
        }
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.chars().count() < OUTPUT_MAX_CHARS {
                    out.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if out.chars().count() > OUTPUT_TAIL_CAP {
                        out = out.chars().take(OUTPUT_MAX_CHARS).collect();
                    }
                }
            }
        }
    }
    out
}

const OUTPUT_TAIL_CAP: usize = OUTPUT_MAX_CHARS;

fn lookup_worktree_path(
    req: &OpenWorktreeRequest,
    env: &RhEnvironment,
) -> Result<String, NativeActionResult> {
    let args = [
        "worktrees",
        "path",
        "--repository",
        req.repository_id.as_str(),
        "--worktree",
        req.worktree_id.as_str(),
    ];
    let output = rh_command(env)
        .and_then(|mut cmd| run_bounded_command(cmd.args(args), WORKTREE_PATH_TIMEOUT));
    let out = match output {
        Ok(output) => output,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(NativeActionResult::err(
                CLI_NOT_FOUND,
                CLI_NOT_FOUND_ACTION,
                CLI_NOT_FOUND_DETAIL,
            ))
        }
        Err(err) => {
            return Err(NativeActionResult::err(
                "worktree_path_failed",
                "Try again. If it fails again, reopen the app.",
                err.to_string(),
            ))
        }
    };

    if out.timed_out || out.code != Some(0) {
        let cli_code = decode_cli_error_code(&out.stderr);
        let status = if out.timed_out {
            format!("no answer within {} ms", WORKTREE_PATH_TIMEOUT.as_millis())
        } else {
            format!("exit {}", out.code.map_or_else(|| "unknown".to_owned(), |c| c.to_string()))
        };
        return Err(NativeActionResult::err(
            "worktree_path_failed",
            "Reload the Worktrees page and try again.",
            match cli_code {
                Some(code) => format!("rh worktrees path: {code}"),
                None => format!("rh worktrees path: {status}"),
            },
        ));
    }

    decode_worktree_path_output(&out.stdout, req).ok_or_else(|| {
        NativeActionResult::err(
            "worktree_path_invalid",
            CLI_NOT_FOUND_ACTION,
            "rh worktrees path did not return the requested worktree with an absolute path",
        )
    })
}

pub async fn open_worktree(
    repository_id: String,
    worktree_id: String,
    target: String,
) -> NativeActionResult {
    let Some(req) = decode_open_worktree_request(&repository_id, &worktree_id, &target) else {
        return NativeActionResult::err(
            "open_request_invalid",
            "Reload the console, then try again.",
            "The page sent a request that is not a registered repository and worktree id with a terminal or editor target.",
        );
    };

    let env = {
        let guard = runtime().lock().unwrap_or_else(|e| e.into_inner());
        guard.rh_environment.clone()
    };
    let Some(env) = env else {
        return NativeActionResult::err(
            "server_unavailable",
            "Wait for startup to complete, then try again.",
            #[cfg(unix)]
            "Login shell environment is not initialized yet.",
            #[cfg(windows)]
            "The rh command is not initialized yet.",
        );
    };

    let req_clone = req.clone();
    let path = match run_blocking(move || lookup_worktree_path(&req_clone, &env)).await {
        Ok(p) => p,
        Err(err) => return err,
    };

    let editor = match req.target {
        OpenTarget::Terminal => None,
        OpenTarget::Editor => {
            let pref_file = match preferences_file_path() {
                Ok(p) => p,
                Err(err) => return err,
            };
            match read_editor_preference(&pref_file) {
                Ok(Some(existing)) => Some(existing),
                Ok(None) => {
                    let chosen = choose_editor().await;
                    if !chosen.ok {
                        return chosen;
                    }
                    match chosen.value {
                        Some(v) => Some(v),
                        None => return NativeActionResult::cancelled(),
                    }
                }
                Err(err) => return err,
            }
        }
    };

    run_blocking(move || launch_worktree(path, editor)).await
}

#[cfg(target_os = "macos")]
fn launch_worktree(path: String, editor: Option<String>) -> NativeActionResult {
    let app = editor.as_deref().unwrap_or(TERMINAL_APP);
    match run_bounded_command(
        Command::new("/usr/bin/open").args(["-a", app, &path]),
        WORKTREE_PATH_TIMEOUT,
    ) {
        Ok(out) if !out.timed_out && out.code == Some(0) => NativeActionResult::success(Some(path)),
        Ok(out) => {
            let reason = out.stderr.trim();
            let detail = if reason.is_empty() {
                format!(
                    "open -a {app}: {}",
                    out.code.map_or_else(|| "timeout".to_owned(), |c| format!("exit {c}"))
                )
            } else {
                format!("open -a {app}: {reason}")
            };
            NativeActionResult::err(
                "open_failed",
                if editor.is_none() {
                    "Check that Terminal opens, then try again."
                } else {
                    "Choose another editor with Repo Harness > Choose Editor…, then try again."
                },
                detail,
            )
        }
        Err(err) => NativeActionResult::err(
            "open_failed",
            "Try again. If it fails again, reopen the app.",
            err.to_string(),
        ),
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn launch_worktree(path: String, editor: Option<String>) -> NativeActionResult {
    let (mut cmd, next_action) = if let Some(editor) = editor {
        let mut cmd = Command::new(editor);
        cmd.arg(&path);
        (cmd, CHOOSE_EDITOR_REPAIR.to_owned())
    } else {
        let mut cmd = Command::new(TERMINAL_APP);
        #[cfg(windows)]
        cmd.args(["-d", &path]);
        #[cfg(target_os = "linux")]
        cmd.current_dir(&path);
        (cmd, format!("Check that {TERMINAL_APP} is installed and on PATH, then try again."))
    };
    match cmd.spawn() {
        Ok(child) => {
            #[cfg(target_os = "linux")]
            std::thread::spawn(move || {
                let mut child = child;
                let _ = child.wait();
            });
            #[cfg(windows)]
            drop(child);
            NativeActionResult::success(Some(path))
        }
        Err(err) => NativeActionResult::err("open_failed", &next_action, err.to_string()),
    }
}

#[cfg(test)]
mod attachment_tests {
    use super::*;
    #[test]
    fn selected_file_snapshot_is_independent_of_later_original_bytes() {
        let home=std::env::temp_dir().join(format!("rh-attachment-fixture-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir(&home).unwrap();
        let source=home.join("selected.txt");let root=home.join("snapshots");
        std::fs::write(&source,b"selected A").unwrap();
        let files=snapshot_attachments(&root,&[source.clone()]).unwrap();
        let descriptor=&files[0];let id=descriptor["id"].as_str().unwrap();
        std::fs::write(&source,b"later B").unwrap();
        let snapshot=root.join(id).join("file.txt");
        assert_eq!(std::fs::read(&snapshot).unwrap(),b"selected A");
        assert_eq!(descriptor["bytes"].as_u64(),Some(10));
        assert_eq!(descriptor["sha256"].as_str().unwrap(),format!("sha256:{}",Sha256::digest(b"selected A").iter().map(|byte|format!("{byte:02x}")).collect::<String>()));
        assert!(!descriptor.to_string().contains(source.to_str().unwrap()));
        #[cfg(windows)] { let mut p=std::fs::metadata(&snapshot).unwrap().permissions();p.set_readonly(false);std::fs::set_permissions(&snapshot,p).unwrap(); }
        std::fs::remove_dir_all(home).unwrap();
    }
}
