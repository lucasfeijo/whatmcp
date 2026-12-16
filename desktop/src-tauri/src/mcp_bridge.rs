//! Same-user Unix socket -> app-owned MCP child. No TCP listener or new credentials.
use super::{spawn_backend_mcp, Shared};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::{
        fs::PermissionsExt,
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    process::Child,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};
type Children = Arc<Mutex<Vec<Arc<Mutex<Child>>>>>;
pub struct Bridge {
    stopped: Arc<AtomicBool>,
    children: Children,
    path: PathBuf,
}
fn reply(output: &Arc<Mutex<UnixStream>>, value: &Value) -> Result<(), String> {
    let mut output = output.lock().map_err(|_| "MCP output unavailable")?;
    serde_json::to_writer(&mut *output, value).map_err(|e| e.to_string())?;
    output
        .write_all(b"\n")
        .and_then(|_| output.flush())
        .map_err(|e| e.to_string())
}
const PROFILE_CHANGED: &str = "Archive selection changed in WhatMCP.app. Reconnect MCP.";
const SYNC_FAILED: &str = "Sync failed. Check Activity in WhatMCP.app before retrying.";

fn public_error(error: &str) -> String {
    // Only forward actions the user can take. Job details stay in the desktop UI.
    match error {
        "Authorize a five-minute capture in Settings → Dados e acesso first." => error.into(),
        "Another desktop job is running" => "Another job is already running in WhatMCP.app.".into(),
        _ => SYNC_FAILED.into(),
    }
}

fn ask(state: &Shared, expected_root: &Path, method: &str, params: Value) -> Result<Value, String> {
    let updating = state.updating.lock().map_err(|_| "Update unavailable")?;
    if *updating {
        return Err("App update in progress".into());
    }
    // A profile switch can occur between collection and indexing. Check under
    // the same lock as the command so neither job can run on the new archive.
    let mut backend = state.backend.lock().map_err(|_| "Runtime unavailable")?;
    let selected = backend
        .as_mut()
        .filter(|b| b.mode != "demo" && b.root == expected_root)
        .ok_or(PROFILE_CHANGED)?;
    selected
        .ask(method, params)
        .map_err(|error| public_error(&error))
}

fn job(state: &Shared, root: &Path, kind: &str, stopped: &AtomicBool) -> Result<(), String> {
    let started = ask(state, root, "start-job", json!({"kind":kind}))?;
    let id = started["id"].as_str().ok_or(SYNC_FAILED)?;
    let deadline = Instant::now() + Duration::from_secs(590);
    while Instant::now() < deadline && !stopped.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(500));
        let status = ask(state, root, "overview", json!({}))?;
        let current = status["jobs"]
            .as_array()
            .and_then(|jobs| jobs.iter().find(|j| j["id"] == id))
            .ok_or("Sync job is no longer available")?;
        match current["state"].as_str() {
            Some("done") => return Ok(()),
            Some("running") => {}
            _ => return Err(SYNC_FAILED.into()),
        }
    }
    Err("Stopped waiting for WhatMCP.app. Check Activity before retrying.".into())
}

fn sync(
    state: &Shared,
    root: &Path,
    request: &Value,
    stopped: &AtomicBool,
) -> Result<String, String> {
    let args = &request["params"]["arguments"];
    if !args.is_null()
        && (!args.is_object()
            || args
                .as_object()
                .unwrap()
                .iter()
                .any(|(k, v)| k != "full" || !v.is_boolean()))
    {
        return Err("Invalid sync_archive arguments".into());
    }
    if args["full"] == true {
        return Err(
            "Full re-import is not supported by the app bridge. Use an incremental sync.".into(),
        );
    }
    // The app's existing five-minute authorization is required. MCP never grants it.
    job(state, root, "sync", stopped)?;
    job(state, root, "embed", stopped)?;
    let status = ask(state, root, "overview", json!({}))?;
    Ok(format!(
        "Sync complete (incremental pass).\narchive now holds {} message(s) across {} chat(s)",
        status["messages"], status["threads"]
    ))
}

fn serve(
    stream: UnixStream,
    state: Weak<super::Desktop>,
    stopped: Arc<AtomicBool>,
    children: Children,
) -> Result<(), String> {
    let state = state.upgrade().ok_or("App closed")?;
    let ready_until = Instant::now() + Duration::from_secs(10);
    let (mode, expected_root) = loop {
        let root = {
            let guard = state.backend.lock().map_err(|_| "Runtime unavailable")?;
            guard
                .as_ref()
                .filter(|b| b.mode != "demo")
                .map(|b| (b.mode.clone(), b.root.clone()))
        };
        if let Some(root) = root {
            break root;
        }
        if Instant::now() >= ready_until {
            return Err("Select your existing archive in WhatMCP.app before connecting MCP".into());
        }
        thread::sleep(Duration::from_millis(200));
    };
    let mut child = spawn_backend_mcp(&state, &mode, &expected_root)?;
    let mut input = child.stdin.take().ok_or("Missing MCP input")?;
    let stdout = child.stdout.take().ok_or("Missing MCP output")?;
    let child = Arc::new(Mutex::new(child));
    children
        .lock()
        .map_err(|_| "MCP workers unavailable")?
        .push(child.clone());
    let output = Arc::new(Mutex::new(stream.try_clone().map_err(|e| e.to_string())?));
    let writer = output.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Ok(mut target) = writer.lock() else { break };
            if target
                .write_all(line.as_bytes())
                .and_then(|_| target.write_all(b"\n"))
                .and_then(|_| target.flush())
                .is_err()
            {
                break;
            }
        }
        if let Ok(target) = writer.lock() {
            let _ = target.shutdown(std::net::Shutdown::Both);
        }
    });
    let result = (|| {
        let mut reader = BufReader::new(stream);
        while !stopped.load(Ordering::SeqCst) {
            let mut line = String::new();
            // MCP requests are bounded; no unbounded line allocation from a local caller.
            let count = std::io::Read::take(&mut reader, 1_048_577)
                .read_line(&mut line)
                .map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            if count > 1_048_576 || !line.ends_with('\n') {
                return Err("MCP request exceeds size limit".into());
            }
            let request: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
            let profile_changed = state
                .backend
                .lock()
                .map_err(|_| "Runtime unavailable")?
                .as_ref()
                .map(|b| b.mode != mode || b.root != expected_root)
                .unwrap_or(true);
            if profile_changed {
                reply(
                    &output,
                    &json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32000,"message":PROFILE_CHANGED}}),
                )?;
                break;
            }
            if request["method"] == "tools/call" && request["params"]["name"] == "sync_archive" {
                if request.get("id").is_none() {
                    continue;
                }
                let result = sync(&state, &expected_root, &request, &stopped);
                let failed = result.is_err();
                reply(
                    &output,
                    &json!({"jsonrpc":"2.0","id":request["id"],"result":{"content":[{"type":"text","text":result.unwrap_or_else(|e|e)}],"isError":failed}}),
                )?;
            } else {
                input
                    .write_all(line.as_bytes())
                    .and_then(|_| input.flush())
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })();
    drop(input);
    if let Ok(mut c) = child.lock() {
        let _ = c.kill();
        let _ = c.wait();
    }
    if let Ok(mut list) = children.lock() {
        list.retain(|c| !Arc::ptr_eq(c, &child));
    }
    result
}
impl Bridge {
    pub fn start(state: &Shared) -> Result<Self, String> {
        let dir = state.data.join("mcp");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        let path = dir.join("stdio.sock");
        if path.exists() {
            if UnixStream::connect(&path).is_ok() {
                return Err("Another WhatMCP MCP bridge is active".into());
            }
            use std::os::unix::fs::FileTypeExt;
            if !fs::symlink_metadata(&path)
                .map_err(|e| e.to_string())?
                .file_type()
                .is_socket()
            {
                return Err("Unexpected file at MCP socket path".into());
            }
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        let listener = UnixListener::bind(&path).map_err(|e| e.to_string())?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
        let stopped = Arc::new(AtomicBool::new(false));
        let children: Children = Arc::new(Mutex::new(Vec::new()));
        let weak = Arc::downgrade(state);
        let stop = stopped.clone();
        let workers = children.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let weak = weak.clone();
                let stop = stop.clone();
                let workers = workers.clone();
                thread::spawn(move || {
                    let _ = serve(stream, weak, stop, workers);
                });
            }
        });
        Ok(Self {
            stopped,
            children,
            path,
        })
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Ok(mut children) = self.children.lock() {
            for child in children.drain(..) {
                if let Ok(mut c) = child.lock() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
        }
        let _ = UnixStream::connect(&self.path);
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{spawn_backend, Desktop, Onboarding};

    #[test]
    fn only_actionable_sync_errors_are_public() {
        assert_eq!(public_error("private worker diagnostics"), SYNC_FAILED);
        assert!(public_error("Another desktop job is running").contains("already running"));
    }

    #[test]
    fn bridge_reads_the_selected_fixture_and_rejects_stale_connections() {
        let data = std::env::temp_dir().join(format!("whatmcp-bridge-{}", std::process::id()));
        fs::create_dir(&data).unwrap();
        let profile = data.join("fixture");
        let state = Arc::new(Desktop {
            resources: Path::new(env!("CARGO_MANIFEST_DIR")).join("resources"),
            source_home: data.to_string_lossy().into_owned(),
            data: data.clone(),
            backend: Mutex::new(None),
            onboarding: Mutex::new(Onboarding::default()),
            updating: Mutex::new(false),
            bridge: Mutex::new(None),
        });

        // Reopen a synthetic archive as an existing profile. Never grant the capture lease.
        let mut seed = spawn_backend(&state, "demo", &profile).unwrap();
        assert_eq!(seed.ask("overview", json!({})).unwrap()["messages"], 14);
        seed.stop();
        let backend = spawn_backend(&state, "existing", &profile).unwrap();
        *state.backend.lock().unwrap() = Some(backend);

        let (client, server) = UnixStream::pair().unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(15)))
            .unwrap();
        let weak = Arc::downgrade(&state);
        let worker = thread::spawn(move || serve(server, weak, Arc::default(), Arc::default()));
        let mut reader = BufReader::new(client);
        let mut request = |id: u32, method: &str, params: Value| -> Value {
            writeln!(
                reader.get_mut(),
                "{}",
                json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params})
            )
            .unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let reply: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(reply["id"], id);
            reply
        };
        let init = request(
            1,
            "initialize",
            json!({
                "protocolVersion":"2024-11-05","capabilities":{},
                "clientInfo":{"name":"test","version":"1"}
            }),
        );
        assert!(init["result"]["serverInfo"].is_object());
        let chats = request(2, "tools/call", json!({"name":"list_chats","arguments":{}}));
        assert!(chats["result"]["content"]
            .to_string()
            .contains("Projeto Aurora"));
        let denied = request(
            3,
            "tools/call",
            json!({"name":"sync_archive","arguments":{}}),
        );
        assert_eq!(denied["result"]["isError"], true);
        assert!(denied["result"]["content"]
            .to_string()
            .contains("Authorize a five-minute capture"));

        let mut previous = state.backend.lock().unwrap().take().unwrap();
        assert_eq!(
            ask(&state, &profile, "overview", json!({})).unwrap_err(),
            PROFILE_CHANGED
        );
        let closed = request(4, "tools/list", json!({}));
        assert_eq!(closed["error"]["message"], PROFILE_CHANGED);
        worker.join().unwrap().unwrap();
        previous.stop();
        fs::remove_dir_all(data).unwrap();
    }
}
