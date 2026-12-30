//! The note of the hours sent live (decision 273): `live-hours.json` beside the settings, read
//! only when the operator sends a trip's files, so that nothing sent as it was heard is sent
//! again as history.
//!
//! - An hour is noted before its batch is posted, never after: a batch the server took and
//!   whose reply was lost is noted too. It comes out again only when the request certainly never
//!   left ([`crate::http::NoReply`]).
//! - Its periods are listed (`posted`) before it is posted, until something says what became of
//!   them.
//! - A batch dropped unsent from an hour that is noted for others is listed by its periods
//!   (`never_sent`), so a trip without internet loses nothing of the hours it begins and ends in.
//! - If the note cannot be written, or not opened just now, it is kept in a second file beside
//!   the outbox until it can, and live sending goes on. With neither, live sending waits, but no
//!   longer than [`HOLD_S`] after what waits was heard; that needs nothing kept over a restart.
//! - `settings.json` holds when the noting began (`Settings::hours_from`). With that there and
//!   the note missing or damaged, every hour up to the next noting counts as perhaps sent. A note
//!   that is there but cannot be opened is read again later, and never written over.

use std::collections::BTreeSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The longest live sending waits for a note that cannot be written anywhere.
pub const HOLD_S: u64 = 86_400;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Noted {
    /// When the noting began, Unix seconds. `None`: it has not.
    pub from: Option<u64>,
    /// The note was lost: any hour before this may have been sent.
    #[serde(default)]
    pub unsure_until: u64,
    /// Hours since 1970 holding a period sent, or about to be.
    pub hours: BTreeSet<u64>,
    /// Periods of those hours dropped unsent.
    #[serde(default)]
    pub never_sent: BTreeSet<Period>,
    /// Periods still waiting that the server may have all the same.
    #[serde(default)]
    posted: BTreeSet<Period>,
}

/// The start in half seconds since 1970, and the band.
type Period = (u64, String);

impl Noted {
    fn join(&mut self, other: Noted) {
        self.from = self.from.into_iter().chain(other.from).min();
        self.unsure_until = self.unsure_until.max(other.unsure_until);
        self.hours.extend(other.hours);
        self.never_sent.extend(other.never_sent);
        self.posted.extend(other.posted);
    }
}

enum Found {
    Note(Noted),
    Missing,
    Damaged,
    /// There, but it cannot be opened now.
    Closed,
}

fn read(path: &Path) -> Found {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_or(Found::Damaged, Found::Note),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Found::Missing,
        Err(_) => Found::Closed,
    }
}

/// Written whole to a new file and moved into place, so a stop part-way leaves the old one.
fn write(path: &Path, noted: &Noted) -> io::Result<()> {
    std::fs::create_dir_all(path.parent().expect("a file in a folder"))?;
    let new = path.with_extension("json.new");
    let mut file = std::fs::File::create(&new)?;
    file.write_all(serde_json::to_string(noted).expect("the note is plain data").as_bytes())?;
    file.sync_all()?;
    std::fs::rename(new, path)
}

pub struct LiveHours {
    path: PathBuf,
    /// The second place, used only while the first cannot be written or opened.
    spare: PathBuf,
    noted: Noted,
    /// The file at `path` holds `noted`.
    kept: bool,
    /// The file at `path` has not been read yet: it could not be opened.
    closed: bool,
    /// What the last request added to the note.
    new: (BTreeSet<u64>, BTreeSet<Period>),
}

/// The hours holding the periods of `heard` batches, one JSON object a line.
pub fn hours_of<'a>(lines: impl IntoIterator<Item = &'a str>) -> BTreeSet<u64> {
    periods_of(lines).iter().map(hour_of).collect()
}

fn hour_of((half, _): &Period) -> u64 {
    half / 7200
}

fn periods_of<'a>(lines: impl IntoIterator<Item = &'a str>) -> BTreeSet<Period> {
    let batches = lines.into_iter().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok());
    batches
        .flat_map(|b| {
            let band = b["band"].as_str().unwrap_or_default().to_string();
            let starts: Vec<f64> = b["slots"].as_array().into_iter().flatten().filter_map(|s| s["t"].as_f64()).collect();
            starts.into_iter().map(move |t| ((t * 2.0) as u64, band.clone()))
        })
        .collect()
}

impl LiveHours {
    /// `began`: when the settings say the noting began.
    pub fn open(config_dir: &Path, data_dir: &Path, began: Option<u64>) -> LiveHours {
        let (path, spare) = (config_dir.join("live-hours.json"), data_dir.join("live-hours-spare.json"));
        let lost = Noted { from: began, unsure_until: u64::MAX, ..Noted::default() };
        let main = read(&path);
        let closed = matches!(main, Found::Closed);
        let (mut noted, mut kept) = (Noted::default(), false);
        // The second file holds all that was known when it was written, the first file's too
        // unless that was closed.
        let second = read(&spare);
        match (main, &second) {
            (Found::Note(n), _) => (noted, kept) = (n, true),
            (Found::Missing, Found::Missing) if began.is_none() => {}
            (Found::Closed, _) | (Found::Missing, Found::Note(_)) => noted.from = began,
            _ => noted = lost.clone(),
        }
        match second {
            Found::Note(n) => (_, kept) = (noted.join(n), false),
            Found::Missing => {}
            Found::Damaged | Found::Closed => (_, kept) = (noted.join(lost), false),
        }
        LiveHours { path, spare, noted, kept, closed, new: Default::default() }
    }

    /// What is noted. While the note cannot be opened, any hour may have been sent.
    pub fn noted(&mut self) -> Noted {
        self.read_again();
        let mut noted = self.noted.clone();
        if self.closed {
            noted.unsure_until = u64::MAX;
        }
        noted
    }

    fn read_again(&mut self) {
        if !self.closed {
            return;
        }
        match read(&self.path) {
            Found::Closed => return,
            Found::Note(n) => self.noted.join(n),
            Found::Missing | Found::Damaged => self.noted.unsure_until = u64::MAX,
        }
        (self.closed, self.kept) = (false, false);
    }

    /// Notes that the noting has begun: with the first batch, or again after the note was lost.
    /// `Ok` once a file holds it.
    pub fn begin(&mut self, now: u64) -> io::Result<()> {
        self.read_again();
        if self.noted.from.is_none() {
            (self.noted.from, self.kept) = (Some(now), false);
        }
        if self.noted.unsure_until == u64::MAX {
            (self.noted.unsure_until, self.kept) = (now, false);
        }
        self.save()
    }

    /// Notes `batch`, about to be posted at `now`.
    pub fn note(&mut self, now: u64, batch: &[String]) -> io::Result<()> {
        self.read_again();
        let periods = periods_of(batch.iter().map(String::as_str));
        let hours: BTreeSet<u64> = periods.iter().map(hour_of).collect();
        self.new = (&hours - &self.noted.hours, &periods - &self.noted.posted);
        self.kept &= self.new.0.is_empty() && self.new.1.is_empty();
        self.noted.hours.extend(hours);
        self.noted.posted.extend(periods);
        self.begin(now)
    }

    /// The request last noted certainly never left: what it added comes out again.
    pub fn never_left(&mut self) {
        let hours = std::mem::take(&mut self.new.0);
        self.noted.hours = &self.noted.hours - &hours;
        self.not_taken();
        // Not written, it is tried again at the next noting; until then more is noted, not less.
        let _ = self.save();
    }

    /// The server said it did not take the request last noted.
    pub fn not_taken(&mut self) {
        let periods = std::mem::take(&mut self.new.1);
        self.noted.posted = &self.noted.posted - &periods;
        self.kept = false;
    }

    /// The server answered for `batch`.
    pub fn answered(&mut self, batch: &[String]) {
        self.noted.posted = &self.noted.posted - &periods_of(batch.iter().map(String::as_str));
        self.kept = false;
    }

    /// `batches` were dropped, with `waiting` still to go. A period the server may have all the
    /// same is not counted as unsent. Written with the next noting.
    pub fn dropped(&mut self, batches: &[String], waiting: &str) {
        let periods = periods_of(batches.iter().map(String::as_str));
        let unsure = self.noted.unsure_until;
        self.noted.never_sent.extend((&periods - &self.noted.posted).into_iter().filter(|(half, _)| half / 2 >= unsure));
        self.noted.posted = &self.noted.posted - &periods;
        // Of an hour of which nothing was or will be sent, nothing need be said.
        let waiting = hours_of(waiting.lines());
        self.noted.never_sent.retain(|p| waiting.contains(&hour_of(p)) || self.noted.hours.contains(&hour_of(p)));
        self.kept = false;
    }

    /// `Ok` once a file holds the note: the one beside the settings, or else the second.
    fn save(&mut self) -> io::Result<()> {
        if self.kept {
            return Ok(());
        }
        let first = if self.closed { Err(io::Error::other("the note cannot be opened")) } else { write(&self.path, &self.noted) };
        match first {
            Ok(()) => {
                // Left behind, it only says what the first says.
                let _ = std::fs::remove_file(&self.spare);
                self.kept = true;
                Ok(())
            }
            Err(e) => write(&self.spare, &self.noted).map_err(|_| e),
        }
    }
}
