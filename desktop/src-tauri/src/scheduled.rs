// launchd invokes the same macOS app executable used by the UI. Keep the
// responsible process alive and wait for its private runtime. Do not attach
// to the single-instance GUI, start an MCP listener, or create any profiles.
use crate::{runtime_command, Onboarding};
use std::path::{Path, PathBuf};
use std::process::Stdio;

fn selected(data: &Path) -> Result<Option<(String, PathBuf)>, String> {
    let prefs = Onboarding::load(data);
    if !prefs.complete || prefs.choice != "ready" || prefs.mode == "demo" {
        return Ok(None);
    }
    let (mode, root) = prefs.selected(data)?;
    if !root.join("config.json").is_file() || !root.join("archive.db").is_file() {
        return Err("Scheduled profile unavailable".into());
    }
    Ok(Some((mode, root)))
}

pub fn run() -> Result<i32, String> {
    let home = std::env::var("HOME").map_err(|_| "Missing user home")?;
    let home_dir = Path::new(&home);
    if !home_dir.is_absolute() {
        return Err("Invalid user home".into());
    }
    let data = home_dir.join("Library/Application Support/com.whatmcp.desktop");
    if !data.join("automatic-sync.json").is_file() {
        return Ok(0);
    }
    let Some((mode, root)) = selected(&data)? else {
        return Ok(0);
    };
    let exe = std::env::current_exe().map_err(|_| "Missing app executable")?;
    let contents = exe
        .parent()
        .and_then(Path::parent)
        .ok_or("Missing app bundle")?;
    if !contents.ends_with("Contents") {
        return Err("Scheduled sync requires the packaged application".into());
    }
    let mut cmd = runtime_command(
        &contents.join("Resources"),
        &data,
        &home,
        &mode,
        &root,
        "scheduled.ts",
    )?;
    let status = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| "Cannot start scheduled sync")?;
    Ok(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_requires_a_completed_real_profile_with_an_existing_database() {
        let data =
            std::env::temp_dir().join(format!("whatmcp-schedule-test-{}", std::process::id()));
        std::fs::create_dir(&data).unwrap();
        assert_eq!(selected(&data).unwrap(), None);
        let mut prefs = Onboarding::default();
        prefs.profile("demo", &data);
        prefs.save(&data).unwrap();
        assert_eq!(selected(&data).unwrap(), None);
        prefs.profile("existing", &data);
        prefs.save(&data).unwrap();
        std::fs::write(data.join("config.json"), "{}").unwrap();
        assert!(selected(&data).is_err());
        std::fs::write(data.join("archive.db"), "").unwrap();
        assert_eq!(
            selected(&data).unwrap(),
            Some(("existing".into(), data.clone()))
        );
        prefs.choice = "setup".into();
        prefs.save(&data).unwrap();
        assert_eq!(selected(&data).unwrap(), None);
        std::fs::remove_dir_all(data).unwrap();
    }
}
