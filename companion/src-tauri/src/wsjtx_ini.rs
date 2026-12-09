//! Where WSJT-X and JTDX are set to send their UDP messages, read from their settings files,
//! and where those files are: one per instance, those started with `--rig-name` included.
//! Here only the UDP Server address and port are read; `files::settings_for` reads the
//! callsign and locator once the first screen is passed. Nothing else in the file is kept or
//! logged. Before the first screen is passed, only WSJT-X.ini's are read (the owner,
//! 2026-12-09); JTDX's and those of `--rig-name` instances wait for it.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::files::Program;

/// Where a program's settings file says it sends its UDP messages.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sender {
    /// The instance: "WSJT-X", "JTDX", or "WSJT-X - xxx" for one started with `--rig-name`.
    pub name: String,
    pub addr: String,
    pub port: u16,
}

/// The settings file of WSJT-X or JTDX, by the instance's name: `<name>.ini` in Qt's
/// configuration location for it.
pub fn path_for(program: &str) -> Option<PathBuf> {
    let file = format!("{program}.ini");
    #[cfg(windows)]
    let path = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join(program).join(&file));
    #[cfg(target_os = "macos")]
    let path = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Preferences").join(&file));
    #[cfg(all(unix, not(target_os = "macos")))]
    let path = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|d| d.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .map(|d| d.join(&file));
    path
}

/// Qt's configuration location, where the settings files are or, on Windows, where each
/// instance has a folder holding its own.
fn config_location() -> Option<PathBuf> {
    #[cfg(windows)]
    let dir = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let dir = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Preferences"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let dir = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|d| d.is_absolute()).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));
    dir
}

/// The names of the instances of WSJT-X and JTDX that may have a settings file in
/// `location`: each program's own, and each one started with `--rig-name` found there, by
/// its folder (`<name>/<name>.ini`, Windows) or its file (`<name>.ini`). Before the first
/// screen is passed (`consented` false), WSJT-X's own alone, and `location` is not listed.
pub fn instances_in(location: &Path, consented: bool) -> Vec<String> {
    if !consented {
        return vec!["WSJT-X".to_string()];
    }
    let mut names: Vec<String> = Program::ALL.iter().map(|p| p.name().to_string()).collect();
    if let Ok(entries) = std::fs::read_dir(location) {
        for e in entries.flatten() {
            let Some(file) = e.file_name().to_str().map(str::to_string) else { continue };
            let name = file.strip_suffix(".ini").unwrap_or(&file).to_string();
            if Program::of(&name).is_some() && !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

/// The settings files of every instance, whether or not they exist.
fn paths(consented: bool) -> Vec<(String, PathBuf)> {
    let Some(location) = config_location() else { return Vec::new() };
    instances_in(&location, consented).into_iter().filter_map(|name| path_for(&name).map(|p| (name, p))).collect()
}

/// Where each instance whose settings file can be read sends its UDP messages. A file that
/// does not say sends to the programs' default, 127.0.0.1 port 2237.
pub fn senders(consented: bool) -> Vec<Sender> {
    paths(consented)
        .into_iter()
        .filter_map(|(name, path)| {
            Some(sender(&name, &String::from_utf8_lossy(&std::fs::read(path).ok()?)))
        })
        .collect()
}

/// Where the instance `name` sends, from the text of its settings file.
pub fn sender(name: &str, text: &str) -> Sender {
    let (addr, port) = parse(text).unwrap_or_else(|| ("127.0.0.1".into(), 2237));
    Sender { name: name.to_string(), addr, port }
}

/// When each settings file was last changed, or that it is not there: cheap to ask every
/// second, so a change is acted on at once.
pub fn stamps(consented: bool) -> Vec<(PathBuf, Option<SystemTime>)> {
    paths(consented).into_iter().map(|(_, path)| {
        let changed = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        (path, changed)
    }).collect()
}

/// The UDP Server address and port from the text of WSJT-X.ini, where WSJT-X keeps them:
/// `UDPServer` and `UDPServerPort` in the `[Configuration]` section. One left out is
/// WSJT-X's default; with both left out, nothing.
pub fn parse(text: &str) -> Option<(String, u16)> {
    let mut section = "";
    let (mut addr, mut port) = (None, None);
    for line in text.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name;
            continue;
        }
        if section != "Configuration" {
            continue;
        }
        match line.split_once('=').map(|(k, v)| (k.trim(), v.trim().trim_matches('"'))) {
            Some(("UDPServer", v)) => addr = Some(v.to_string()),
            Some(("UDPServerPort", v)) => port = Some(v.parse().ok()),
            _ => {}
        }
    }
    if addr.is_none() && port.is_none() {
        return None;
    }
    Some((addr.unwrap_or_else(|| "127.0.0.1".into()), port.flatten().unwrap_or(2237)))
}
