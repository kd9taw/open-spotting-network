//! The note of the hours sent live (decision 273): `live-hours.json` beside the settings, read
//! only when the operator sends a trip's files, so that nothing sent as it was heard is sent
//! again as history.
//!
//! - An hour is noted before its batch is posted, never after: a batch the server took and
//!   whose reply was lost is noted too. An hour that cannot be noted is not sent: its batches
//!   wait, and the window says why.
//! - `settings.json` holds when the noting began (`Settings::hours_from`). With that there and
//!   this file missing or damaged, every hour up to the next noting counts as perhaps sent.

use std::collections::BTreeSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Noted {
    /// When the noting began, Unix seconds. `None`: it has not.
    pub from: Option<u64>,
    /// The note was lost: any hour before this may have been sent.
    #[serde(default)]
    pub unsure_until: u64,
    /// Hours since 1970 holding a period sent, or about to be.
    pub hours: BTreeSet<u64>,
}

pub struct LiveHours {
    path: PathBuf,
    noted: Noted,
    /// The file holds `noted`.
    kept: bool,
}

/// The hours holding the periods of `heard` batches, one JSON object a line.
pub fn hours_of<'a>(lines: impl IntoIterator<Item = &'a str>) -> BTreeSet<u64> {
    let batches = lines.into_iter().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok());
    batches.flat_map(|b| b["slots"].as_array().into_iter().flatten().filter_map(|s| s["t"].as_f64()).map(|t| t as u64 / 3600).collect::<Vec<_>>()).collect()
}

impl LiveHours {
    /// `began`: when the settings say the noting began.
    pub fn open(config_dir: &Path, began: Option<u64>) -> LiveHours {
        let path = config_dir.join("live-hours.json");
        let read = std::fs::read_to_string(&path).map_err(|e| e.kind()).and_then(|t| serde_json::from_str::<Noted>(&t).map_err(|_| io::ErrorKind::InvalidData));
        let (noted, kept) = match read {
            Ok(noted) => (noted, true),
            Err(io::ErrorKind::NotFound) if began.is_none() => (Noted::default(), false),
            Err(_) => (Noted { from: began, unsure_until: u64::MAX, hours: BTreeSet::new() }, false),
        };
        LiveHours { path, noted, kept }
    }

    pub fn noted(&self) -> &Noted {
        &self.noted
    }

    /// Live sending is on at `now`: the noting begins, or goes on after the note was lost.
    pub fn begin(&mut self, now: u64) -> io::Result<()> {
        self.note(now, &BTreeSet::new())
    }

    /// Notes `hours`, about to be sent at `now`. `Ok` only once the file holds them.
    pub fn note(&mut self, now: u64, hours: &BTreeSet<u64>) -> io::Result<()> {
        if self.noted.from.is_none() {
            (self.noted.from, self.kept) = (Some(now), false);
        }
        if self.noted.unsure_until == u64::MAX {
            (self.noted.unsure_until, self.kept) = (now, false);
        }
        self.kept &= hours.is_subset(&self.noted.hours);
        self.noted.hours.extend(hours);
        if !self.kept {
            self.save()?;
            self.kept = true;
        }
        Ok(())
    }

    /// Written whole to a new file and moved into place, so a stop part-way leaves the old one.
    fn save(&self) -> io::Result<()> {
        let new = self.path.with_file_name("live-hours.json.new");
        let mut file = std::fs::File::create(&new)?;
        file.write_all(serde_json::to_string(&self.noted).expect("the note is plain data").as_bytes())?;
        file.sync_all()?;
        std::fs::rename(new, &self.path)
    }
}
