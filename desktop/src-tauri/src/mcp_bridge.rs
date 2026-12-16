//! Same-user Unix socket -> app-owned MCP child. No TCP listener or new credentials.
use super::{spawn_backend_mcp, Shared};
use serde_json::{json, Value};
use std::{
    fs, io::{BufRead, BufReader, Write}, os::unix::{fs::PermissionsExt, net::{UnixListener, UnixStream}},
    path::PathBuf, process::Child, sync::{Arc, Mutex, Weak, atomic::{AtomicBool, Ordering}},
    thread, time::{Duration, Instant},
};
type Children = Arc<Mutex<Vec<Arc<Mutex<Child>>>>>;
pub struct Bridge { stopped: Arc<AtomicBool>, children: Children, path: PathBuf }
fn reply(output: &Arc<Mutex<UnixStream>>, value: &Value) -> Result<(), String> {
    let mut output = output.lock().map_err(|_| "MCP output unavailable")?;
    serde_json::to_writer(&mut *output, value).map_err(|e|e.to_string())?;
    output.write_all(b"\n").and_then(|_|output.flush()).map_err(|e|e.to_string())
}
fn ask(state: &Shared, method: &str, params: Value) -> Result<Value, String> {
    if *state.updating.lock().map_err(|_|"Update unavailable")? { return Err("App update in progress".into()); }
    state.backend.lock().map_err(|_|"Runtime unavailable")?.as_mut()
        .ok_or("Select your archive in WhatMCP.app first")?.ask(method, params)
}
fn job(state: &Shared, kind: &str, stopped: &AtomicBool) -> Result<(), String> {
    let started = ask(state, "start-job", json!({"kind":kind}))?;
    let id = started["id"].as_str().ok_or("Missing job ID")?.to_owned();
    let deadline = Instant::now() + Duration::from_secs(590);
    while Instant::now() < deadline && !stopped.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(500));
        let status = ask(state, "overview", json!({}))?;
        let current = status["jobs"].as_array().and_then(|jobs| jobs.iter().find(|j|j["id"]==id))
            .ok_or("Sync job is no longer available")?;
        match current["state"].as_str() {
            Some("done") => return Ok(()),
            Some("running") => {},
            _ => return Err(current["detail"].as_str().unwrap_or("Native sync failed").to_owned()),
        }
    }
    Err("Stopped waiting for WhatMCP.app; check its Activity page before retrying".into())
}
fn sync(state: &Shared, request: &Value, stopped: &AtomicBool) -> Result<String, String> {
    let args=&request["params"]["arguments"];
    if !args.is_null() && (!args.is_object() || args.as_object().unwrap().iter().any(|(k,v)|k!="full"||!v.is_boolean())) {return Err("Invalid sync_archive arguments".into());}
    if request["params"]["arguments"]["full"]==true { return Err("Full re-import is not supported by the app bridge; use an incremental sync".into()); }
    // The app's existing five-minute authorization is required. MCP never grants it.
    job(state, "sync", stopped)?;
    job(state, "embed", stopped)?;
    let status = ask(state, "overview", json!({}))?;
    Ok(format!("Sync complete through WhatMCP.app. Archive: {} messages; {} conversations; {} windows pending embeddings.", status["messages"], status["threads"], status["pendingSegments"]))
}
fn serve(stream: UnixStream, state: Weak<super::Desktop>, stopped: Arc<AtomicBool>, children: Children) -> Result<(), String> {
    let state = state.upgrade().ok_or("App closed")?;
    let ready_until=Instant::now()+Duration::from_secs(10);
    let expected_root=loop {
        let root={let guard=state.backend.lock().map_err(|_|"Runtime unavailable")?;guard.as_ref().filter(|b|b.mode!="demo").map(|b|b.root.clone())};
        if let Some(root)=root {break root;}
        if Instant::now()>=ready_until {return Err("Select your existing archive in WhatMCP.app before connecting MCP".into());}
        thread::sleep(Duration::from_millis(200));
    };
    let mut child = spawn_backend_mcp(&state)?;
    let mut input = child.stdin.take().ok_or("Missing MCP input")?;
    let stdout = child.stdout.take().ok_or("Missing MCP output")?;
    let child = Arc::new(Mutex::new(child));
    children.lock().map_err(|_|"MCP workers unavailable")?.push(child.clone());
    let output = Arc::new(Mutex::new(stream.try_clone().map_err(|e|e.to_string())?));
    let writer = output.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Ok(mut target) = writer.lock() else { break };
            if target.write_all(line.as_bytes()).and_then(|_|target.write_all(b"\n")).and_then(|_|target.flush()).is_err() { break }
        }
        if let Ok(target)=writer.lock(){let _=target.shutdown(std::net::Shutdown::Both);}
    });
    let result = (|| {
        let mut reader = BufReader::new(stream);
        while !stopped.load(Ordering::SeqCst) {
            let mut line = String::new();
            // MCP requests are bounded; no unbounded line allocation from a local caller.
            let count = std::io::Read::take(&mut reader, 1_048_577).read_line(&mut line).map_err(|e|e.to_string())?;
            if count==0 { break }
            if count>1_048_576 || !line.ends_with('\n') { return Err("MCP request exceeds size limit".into()); }
            let request: Value = serde_json::from_str(&line).map_err(|e|e.to_string())?;
            let profile_changed = state.backend.lock().map_err(|_|"Runtime unavailable")?.as_ref().map(|b|b.root!=expected_root).unwrap_or(true);
            if profile_changed {
                reply(&output, &json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32000,"message":"Archive selection changed in WhatMCP.app; reconnect MCP"}}))?;
                break;
            }
            if request["method"]=="tools/call" && request["params"]["name"]=="sync_archive" {
                if request.get("id").is_none() { continue; }
                let result = sync(&state, &request, &stopped);
                let failed = result.is_err();
                reply(&output, &json!({"jsonrpc":"2.0","id":request["id"],"result":{"content":[{"type":"text","text":result.unwrap_or_else(|e|e)}],"isError":failed}}))?;
            } else {
                input.write_all(line.as_bytes()).and_then(|_|input.flush()).map_err(|e|e.to_string())?;
            }
        }
        Ok(())
    })();
    drop(input);
    if let Ok(mut c)=child.lock() { let _=c.kill(); let _=c.wait(); }
    if let Ok(mut list)=children.lock() { list.retain(|c|!Arc::ptr_eq(c,&child)); }
    result
}
impl Bridge {
    pub fn start(state: &Shared) -> Result<Self, String> {
        let dir=state.data.join("mcp"); fs::create_dir_all(&dir).map_err(|e|e.to_string())?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e|e.to_string())?;
        let path=dir.join("stdio.sock");
        if path.exists() {
            if UnixStream::connect(&path).is_ok() { return Err("Another WhatMCP MCP bridge is active".into()); }
            use std::os::unix::fs::FileTypeExt;
            if !fs::symlink_metadata(&path).map_err(|e|e.to_string())?.file_type().is_socket() { return Err("Unexpected file at MCP socket path".into()); }
            fs::remove_file(&path).map_err(|e|e.to_string())?;
        }
        let listener=UnixListener::bind(&path).map_err(|e|e.to_string())?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|e|e.to_string())?;
        let stopped=Arc::new(AtomicBool::new(false)); let children:Children=Arc::new(Mutex::new(Vec::new()));
        let weak=Arc::downgrade(state); let stop=stopped.clone();let workers=children.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                if stop.load(Ordering::SeqCst) { break }
                let Ok(stream)=stream else { continue };
                let weak=weak.clone();let stop=stop.clone();let workers=workers.clone();
                thread::spawn(move || { let _=serve(stream,weak,stop,workers); });
            }
        });
        Ok(Self {stopped,children,path})
    }
    pub fn stop(&self) {
        self.stopped.store(true,Ordering::SeqCst);
        if let Ok(mut children)=self.children.lock() { for child in children.drain(..) {if let Ok(mut c)=child.lock(){let _=c.kill();let _=c.wait();}} }
        let _=UnixStream::connect(&self.path);let _=fs::remove_file(&self.path);
    }
}
