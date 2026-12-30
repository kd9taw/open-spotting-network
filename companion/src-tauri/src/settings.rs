//! What the operator has chosen. Kept as JSON in the program's configuration folder.

use std::net::IpAddr;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::history_words;

pub const ANTENNA_KINDS: [&str; 7] = ["dipole", "vertical", "yagi", "loop", "endfed", "magloop", "other"];
pub const ANTENNA_DIRECTIONS: [&str; 3] = ["omni", "fixed", "rotatable"];
pub const ANTENNA_MOUNTS: [&str; 2] = ["ground", "raised"];
pub const HEIGHT_UNITS: [&str; 2] = ["ft", "m"];
pub const NOTE_MAX: usize = 80;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Display scores. On until the operator turns it off (the owner, 2026-12-06); a saved
    /// `false` stays off. Scores are asked for while this or `send_outcomes` is on (decision 58).
    pub show_scores: bool,
    /// Keep and send contact-outcome records. On until the operator turns it off
    /// (decision 47); the window says so at the top.
    pub send_outcomes: bool,
    pub server: String,
    /// An address to listen to WSJT-X on, chosen by the operator: a multicast group, a
    /// forward port such as GridTracker's, or WSJT-X on another computer. Empty, the
    /// default, follows WSJT-X: its multicast group if it sends to one, and never its
    /// unicast port, which stays free for other programs (decision 132).
    pub udp_addr: String,
    pub udp_port: u16,
    /// Self-declared station details. Empty until the operator fills them in.
    pub power_w: Option<f64>,
    /// One of [`ANTENNA_KINDS`], or empty for "not given".
    pub antenna_kind: String,
    pub antenna_note: String,
    /// Height above ground in metres, where it points, and gain in dBi. Each optional.
    pub antenna_height_m: Option<f64>,
    /// One of [`ANTENNA_DIRECTIONS`], or empty for "not given".
    pub antenna_direction: String,
    pub antenna_gain_dbi: Option<f64>,
    /// For a vertical: one of [`ANTENNA_MOUNTS`], or empty, and how many radials.
    pub antenna_mount: String,
    pub antenna_radials: Option<u32>,
    /// The unit the window shows heights in: one of [`HEIGHT_UNITS`], or empty to go by
    /// the callsign. What is kept and sent is always metres.
    pub height_unit: String,
    /// A finer locator the operator chooses to give. Without it only the four-character
    /// locator from WSJT-X is ever used.
    pub grid_fine: Option<String>,
    /// The operator has answered the first-run screen (decision 87). It shows the sending
    /// notice and changes nothing about what is sent.
    pub first_run_seen: bool,
    /// When the first screen was passed, as far as reading files goes: nothing WSJT-X or
    /// JTDX wrote is read before it, and no line stamped earlier is used. Set by the program
    /// when it first reads, never by the window.
    pub files_from: Option<u64>,
    /// The one-time notice for those who passed the first screen under 0.2.x (the owner,
    /// 2026-12-09): `Some(true)` while it is due, `Some(false)` once OK is pressed or for an
    /// install that passed 0.3.0's first screen. Set by the program, never by the window.
    pub upgrade_notice: Option<bool>,
    /// Send what the radio decodes, the `heard` record (decisions 160 and 167). `None` until
    /// answered: the first screen offers it ticked and saves what its box says; an install
    /// that passed the first screen before is turned on when it opens, if it sends outcomes,
    /// and told so once. A saved `Some(false)` stays off through every update.
    pub send_heard: Option<bool>,
    /// The one-time notice for an install the update turned `send_heard` on for: `Some(true)`
    /// while it is due. Set by the program, never by the window.
    pub heard_notice: Option<bool>,
    /// The main switch, "Take part in OSN" (the owner, 2026-12-13). `Some(false)`: nothing
    /// is sent or kept, whatever the three switches say; on, each of them applies. `None`
    /// until the first screen is answered: "Carry on" turns it on, "Stop sending" off. An
    /// install from before it is turned on when it opens if any of the three is on.
    pub take_part: Option<bool>,
    /// When sending what the radio decodes first began, less a minute: the history upload
    /// stops there, so live and history never hold the same period (decision 167 e). Set by
    /// the program once, never by the window.
    pub heard_from: Option<u64>,
    /// When the hours sent live began to be noted (`live_hours`, decision 273): with this set
    /// and the note gone, the note was lost. Set by the program once, never by the window.
    pub hours_from: Option<u64>,
    /// The notice asking an install that pressed "Send history" under 0.4.0 to send it again,
    /// now that it carries the text of my transmissions (decision 212): `Some(true)` while it
    /// is due, `Some(false)` once "Send history" is pressed or for an install that had sent no
    /// history when it first opened this version. Set by the program, never by the window.
    pub history_notice: Option<bool>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            show_scores: true,
            send_outcomes: true,
            server: "https://api.openspotting.org".to_string(),
            udp_addr: String::new(),
            udp_port: 2237,
            power_w: None,
            antenna_kind: String::new(),
            antenna_note: String::new(),
            antenna_height_m: None,
            antenna_direction: String::new(),
            antenna_gain_dbi: None,
            antenna_mount: String::new(),
            antenna_radials: None,
            height_unit: String::new(),
            grid_fine: None,
            first_run_seen: false,
            files_from: None,
            upgrade_notice: None,
            send_heard: None,
            heard_notice: None,
            take_part: None,
            heard_from: None,
            hours_from: None,
            history_notice: None,
        }
    }
}

/// This install's key, which every part of the history upload carries (the owner, 2026-12-14):
/// the server gives a callsign's history to the first key that sends it. 32 bytes from the
/// system's random source as hex, made on the first run and kept in a file of its own beside
/// the settings, never in `settings.json`, so the window is never given it and cannot change
/// it. Nothing about the station, the computer or the person goes into it.
///
/// A new key is made only when there is no key file. A file that is there but cannot be read as
/// a key is never overwritten: a new key would lose the callsign's history to this install's own
/// earlier uploads. That, or a new key that cannot be saved, is `Err` with the words the window
/// shows, and no history is sent: never a key that the next run would not have. So is a random
/// source that gives no bytes: history pauses with a note, the program goes on.
pub fn install_key(config_dir: &Path) -> Result<String, String> {
    key_in(config_dir, getrandom::fill)
}

/// `install_key`, with the random source given, so that its failing can be tested.
fn key_in(config_dir: &Path, fill: impl FnOnce(&mut [u8]) -> Result<(), getrandom::Error>) -> Result<String, String> {
    let path = config_dir.join("install-key");
    match std::fs::read(&path) {
        Ok(bytes) => match std::str::from_utf8(&bytes).map(str::trim) {
            Ok(key) if key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()) => Ok(key.to_string()),
            _ => Err(history_words::NOTE_KEY_UNREADABLE.to_string()),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = new_key(fill).map_err(|_| history_words::NOTE_KEY_UNMADE.to_string())?;
            keep_key(config_dir, &path, &key).map_err(|_| history_words::NOTE_KEY_UNSAVED.to_string())?;
            Ok(key)
        }
        Err(_) => Err(history_words::NOTE_KEY_UNREADABLE.to_string()),
    }
}

/// Writes the key whole or not at all: to a file beside it, readable and writable only by this
/// user on Unix, then renamed into place.
fn keep_key(config_dir: &Path, path: &Path, key: &str) -> std::io::Result<()> {
    use std::io::Write;
    std::fs::create_dir_all(config_dir)?;
    let temp = config_dir.join("install-key.new");
    // A file left by a run that stopped part way would keep its own permissions.
    let _ = std::fs::remove_file(&temp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options.open(&temp).and_then(|mut f| f.write_all(key.as_bytes()).and_then(|_| f.sync_all())).and_then(|_| std::fs::rename(&temp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

fn new_key(fill: impl FnOnce(&mut [u8]) -> Result<(), getrandom::Error>) -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 32];
    fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// A Maidenhead locator of four or six characters, which is what the server takes.
/// A locator typed in either case, in the usual form: EN52 or EN52wa.
pub fn usual_locator(s: &str) -> String {
    s.chars().enumerate().map(|(i, c)| if i < 4 { c.to_ascii_uppercase() } else { c.to_ascii_lowercase() }).collect()
}

pub(crate) fn is_locator(s: &str) -> bool {
    let b = s.as_bytes();
    let field = |c: &u8| c.to_ascii_uppercase().is_ascii_uppercase() && c.to_ascii_uppercase() <= b'R';
    let sub = |c: &u8| c.to_ascii_uppercase().is_ascii_uppercase() && c.to_ascii_uppercase() <= b'X';
    matches!(b.len(), 4 | 6)
        && b[..2].iter().all(field)
        && b[2..4].iter().all(u8::is_ascii_digit)
        && b.get(4..6).is_none_or(|p| p.iter().all(sub))
}

impl Settings {
    /// "Take part in OSN" is not off. Before the first screen is answered nothing is sent
    /// anyway (`first_run_seen`).
    fn takes_part(&self) -> bool {
        self.take_part != Some(false)
    }

    /// Contact-outcome records are kept and sent: the main switch and "Send contact outcomes".
    pub fn sends_outcomes(&self) -> bool {
        self.takes_part() && self.send_outcomes
    }

    /// Scores are displayed: the main switch and "Show scores".
    pub fn shows_scores(&self) -> bool {
        self.takes_part() && self.show_scores
    }

    /// What the radio decodes is kept and sent: the main switch and its own switch.
    pub fn sends_heard(&self) -> bool {
        self.takes_part() && self.send_heard == Some(true)
    }

    /// The saved settings, or the defaults if there are none or the file cannot be read as
    /// settings.
    pub fn load(path: &Path) -> Settings {
        let mut s: Settings = std::fs::read_to_string(path).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        // A locator saved by an earlier version may be in any case.
        s.grid_fine = s.grid_fine.map(|g| usual_locator(&g));
        // Up to 0.2.7 the default was WSJT-X's own port, saved like any choice. Saved
        // exactly so, it is that old default, not a choice (decision 132).
        if (s.udp_addr.as_str(), s.udp_port) == ("127.0.0.1", 2237) {
            s.udp_addr.clear();
        }
        s
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, serde_json::to_string_pretty(self).expect("settings are plain data"))
    }

    /// Why these settings cannot be kept, in words for the operator.
    pub fn validate(&self) -> Result<(), String> {
        if !(self.server.starts_with("https://") || self.server.starts_with("http://")) {
            return Err("The server address must start with https:// or http://.".into());
        }
        if !self.udp_addr.is_empty() && self.udp_addr.parse::<IpAddr>().is_err() {
            return Err("The UDP address must be empty or an IP address, such as 224.0.0.73 or 127.0.0.1.".into());
        }
        if self.udp_port == 0 {
            return Err("The UDP port must be between 1 and 65535.".into());
        }
        // The range the server takes.
        if self.power_w.is_some_and(|w| !(0.01..=2000.0).contains(&w)) {
            return Err("Power must be between 0.01 and 2000 watts.".into());
        }
        if !self.antenna_kind.is_empty() && !ANTENNA_KINDS.contains(&self.antenna_kind.as_str()) {
            return Err(format!("The antenna kind must be one of: {}.", ANTENNA_KINDS.join(", ")));
        }
        if self.antenna_note.chars().count() > NOTE_MAX {
            return Err(format!("The antenna note can be at most {NOTE_MAX} characters."));
        }
        if self.antenna_note.chars().any(char::is_control) {
            return Err("The antenna note must be a single line of plain text.".into());
        }
        if self.antenna_height_m.is_some_and(|h| !(0.0..=300.0).contains(&h)) {
            return Err("Antenna height must be between 0 and 300 metres.".into());
        }
        if !self.antenna_direction.is_empty() && !ANTENNA_DIRECTIONS.contains(&self.antenna_direction.as_str()) {
            return Err(format!("The antenna direction must be one of: {}.", ANTENNA_DIRECTIONS.join(", ")));
        }
        if self.antenna_gain_dbi.is_some_and(|g| !(-30.0..=40.0).contains(&g)) {
            return Err("Antenna gain must be between -30 and 40 dBi.".into());
        }
        if !self.antenna_mount.is_empty() && !ANTENNA_MOUNTS.contains(&self.antenna_mount.as_str()) {
            return Err(format!("The antenna mounting must be one of: {}.", ANTENNA_MOUNTS.join(", ")));
        }
        if self.antenna_radials.is_some_and(|n| n > 500) {
            return Err("The number of radials must be between 0 and 500.".into());
        }
        if !self.height_unit.is_empty() && !HEIGHT_UNITS.contains(&self.height_unit.as_str()) {
            return Err(format!("The height unit must be one of: {}.", HEIGHT_UNITS.join(", ")));
        }
        if self.grid_fine.as_deref().is_some_and(|g| !is_locator(g)) {
            return Err("The finer locator must be a locator of 4 or 6 characters, such as EN52wa.".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_random_source_that_fails_pauses_history_and_writes_nothing() {
        let dir = std::env::temp_dir().join(format!("osn-key-unmade-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let fail = |_: &mut [u8]| Err(getrandom::Error::UNSUPPORTED);
        assert_eq!(key_in(&dir, fail), Err(history_words::NOTE_KEY_UNMADE.to_string()));
        assert!(!dir.join("install-key").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
