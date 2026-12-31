//! The note of what was sent live (decisions 273 and 282): `live-sent.jsonl` beside the settings,
//! read only when the operator sends a trip's files, so that nothing sent as it was heard is sent
//! again as history.
//!
//! - What a request holds is noted, by period and band, before it is posted, never after: what the
//!   server took and whose reply was lost is noted too. It comes out again only if that request added
//!   it and the server certainly did not take it. But a batch refused for what it is (400, 413, 422,
//!   or by name) stays noted: it does not go from a folder either. Nothing else ever comes out.
//! - Heard over UDP, a period can be placed wrongly here, and ALL.TXT brought later has it right. So
//!   the period after a transmission is noted with it ([`Runs::of`]), and one in which the dial was
//!   turned counts under every band ([`Noted::has`]).
//! - The file is one JSON object a line: the [`Head`], which holds all noted when it was written,
//!   then a [`Line`] for each change since. A line is on the disk before the post, so one cut off is
//!   of a request that never went. The whole is written again after [`LINES`] lines, or when a line
//!   cannot be added.
//! - If the note cannot be written, or not opened just now, it is kept in a second file beside
//!   the outbox until it can, and live sending goes on. With neither, live sending waits, but no
//!   longer than [`HOLD_S`] after what waits was heard; that needs nothing kept over a restart.
//! - `settings.json` holds when the noting began (`Settings::hours_from`). With that there and
//!   the note missing or damaged, everything up to the next noting counts as perhaps sent. The same
//!   with the note there and that gone. A note that is there but cannot be opened is read again
//!   later, and never written over.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The longest live sending waits for a note that cannot be written anywhere.
pub const HOLD_S: u64 = 86_400;
/// Lines after the head before the whole is written again: a day of a request a minute.
const LINES: usize = 1440;
/// The form of the file. One of any other counts as damaged.
const VERSION: u32 = 1;
/// Half seconds in a unit: an FT4 period is one, an FT8 period two.
const UNIT: u64 = 15;
/// Units in a day.
const DAY: u64 = 2 * 86_400 / UNIT;

/// Units of 7.5 s since 1970, those in a row as the first and the last, by band.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "BTreeMap<String, Vec<(u64, u64)>>", into = "BTreeMap<String, Vec<(u64, u64)>>")]
struct Runs(BTreeMap<String, BTreeMap<u64, u64>>);

impl From<Runs> for BTreeMap<String, Vec<(u64, u64)>> {
    fn from(runs: Runs) -> Self {
        runs.0.into_iter().map(|(band, on)| (band, on.into_iter().collect())).collect()
    }
}

impl TryFrom<BTreeMap<String, Vec<(u64, u64)>>> for Runs {
    type Error = &'static str;

    fn try_from(bands: BTreeMap<String, Vec<(u64, u64)>>) -> Result<Runs, Self::Error> {
        let mut out = Runs::default();
        for (band, runs) in bands {
            for (first, last) in runs {
                // Backwards, or a time no clock shows: the file is damaged.
                if first > last || last > u64::from(u32::MAX) {
                    return Err("not periods");
                }
                out.add(&band, first, last);
            }
        }
        Ok(out)
    }
}

impl Runs {
    fn has(&self, band: &str, unit: u64) -> bool {
        self.0.get(band).and_then(|on| on.range(..=unit).next_back()).is_some_and(|(_, last)| *last >= unit)
    }

    fn add(&mut self, band: &str, mut first: u64, mut last: u64) {
        let on = self.0.entry(band.to_string()).or_default();
        // The runs it overlaps or touches become one with it.
        while let Some((&a, &b)) = on.range(..=last + 1).next_back().filter(|(_, b)| **b + 1 >= first) {
            on.remove(&a);
            (first, last) = (first.min(a), last.max(b));
        }
        on.insert(first, last);
    }

    fn remove(&mut self, band: &str, first: u64, last: u64) {
        let Some(on) = self.0.get_mut(band) else { return };
        while let Some((&a, &b)) = on.range(..=last).next_back().filter(|(_, b)| **b >= first) {
            on.remove(&a);
            if b > last {
                on.insert(last + 1, b);
            }
            if a < first {
                on.insert(a, first - 1);
            }
        }
        if on.is_empty() {
            self.0.remove(band);
        }
    }

    fn all(&self) -> impl Iterator<Item = (&str, u64, u64)> {
        self.0.iter().flat_map(|(band, on)| on.iter().map(move |(a, b)| (band.as_str(), *a, *b)))
    }

    fn join(&mut self, other: &Runs) {
        other.all().for_each(|(band, a, b)| self.add(band, a, b));
    }

    fn take_out(&mut self, other: &Runs) {
        other.all().for_each(|(band, a, b)| self.remove(band, a, b));
    }

    /// What the `heard` batches in `lines` hold, one JSON object a line. A transmission heard over UDP
    /// is placed by this computer's clock, a period early if that is slow: the next counts with it.
    fn of<'a>(lines: impl IntoIterator<Item = &'a str>) -> Runs {
        let mut out = Runs::default();
        for b in lines.into_iter().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok()) {
            let units = if b["mode"] == "FT4" { 1 } else { 2 };
            for s in b["slots"].as_array().into_iter().flatten() {
                let Some(t) = s["t"].as_f64() else { continue };
                let first = (t * 2.0) as u64 / UNIT;
                let periods = if s["tx"] == true { 2 } else { 1 };
                out.add(b["band"].as_str().unwrap_or_default(), first, first + periods * units - 1);
            }
        }
        out
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Noted {
    /// When the noting began, Unix seconds. `None`: it has not.
    pub from: Option<u64>,
    /// The note was lost: anything before this may have been sent.
    pub unsure_until: u64,
    sent: Runs,
}

impl Noted {
    /// Whether the period starting at `half`, in half seconds since 1970, was sent on `band`, or
    /// may have been: if it was sent on another band, and the 15 s before were not on that band alone,
    /// the dial may have been turned in it. WSJT-X 2.6 and 2.7 then write its decodes with the old
    /// band, and say the new over UDP.
    pub fn has(&self, half: u64, band: &str) -> bool {
        let unit = half / UNIT;
        let before = [unit.saturating_sub(1), unit.saturating_sub(2)];
        let turned_to = |other: &String| self.sent.has(other, unit) && before.iter().any(|u| self.sent.has(band, *u) || !self.sent.has(other, *u));
        self.sent.has(band, unit) || self.sent.0.keys().any(turned_to)
    }

    /// The days since 1970 something was sent on.
    pub fn days(&self) -> BTreeSet<u64> {
        self.sent.all().flat_map(|(_, a, b)| a / DAY..=b / DAY).collect()
    }

    /// Counts what `lines` hold, still waiting to go live, as sent.
    pub fn waiting(&mut self, lines: &str) {
        self.sent.join(&Runs::of(lines.lines()));
    }

    fn join(&mut self, other: Noted) {
        self.from = self.from.into_iter().chain(other.from).min();
        self.unsure_until = self.unsure_until.max(other.unsure_until);
        self.sent.join(&other.sent);
    }
}

/// The first line of the file.
#[derive(Serialize, Deserialize)]
struct Head {
    v: u32,
    from: Option<u64>,
    unsure_until: u64,
    sent: Runs,
}

/// Any line after it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Line {
    Sent(Runs),
    /// Of the request before it, which the server did not take.
    NotSent(Runs),
}

enum Found {
    /// With how many lines follow the head; `None` when no line may be added to the file.
    Note(Noted, Option<usize>),
    Missing,
    /// There, but it cannot be opened now.
    Closed,
}

fn read(path: &Path) -> Found {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Found::Missing,
        Err(_) => return Found::Closed,
    };
    let mut lines = bytes.split_inclusive(|b| *b == b'\n');
    let head = lines.next().and_then(|l| serde_json::from_slice::<Head>(l).ok()).filter(|h| h.v == VERSION);
    let mut damaged = head.is_none();
    let mut noted = head.map_or_else(Noted::default, |h| Noted { from: h.from, unsure_until: h.unsure_until, sent: h.sent });
    let mut count = 0;
    for line in lines {
        count += 1;
        match serde_json::from_slice(line) {
            Ok(Line::Sent(runs)) => noted.sent.join(&runs),
            Ok(Line::NotSent(runs)) => noted.sent.take_out(&runs),
            // Cut off as it was written: its request never went.
            Err(_) if !line.ends_with(b"\n") => {}
            Err(_) => damaged = true,
        }
    }
    if damaged {
        noted.unsure_until = u64::MAX;
    }
    Found::Note(noted, Some(count).filter(|_| !damaged && bytes.ends_with(b"\n")))
}

/// Written whole to a new file and moved into place, so a stop part-way leaves the old one.
fn write(path: &Path, noted: &Noted) -> io::Result<()> {
    let dir = path.parent().expect("a file in a folder");
    std::fs::create_dir_all(dir)?;
    let new = path.with_extension("jsonl.new");
    let mut file = std::fs::File::create(&new)?;
    let head = Head { v: VERSION, from: noted.from, unsure_until: noted.unsure_until, sent: noted.sent.clone() };
    file.write_all(text(&head).as_bytes())?;
    file.sync_all()?;
    std::fs::rename(new, path)?;
    // Lines are added to the new file from now on: the move must outlast a power cut too.
    // Not every file system can, and Windows not at all.
    let _ = std::fs::File::open(dir).and_then(|d| d.sync_all());
    Ok(())
}

fn add_line(path: &Path, line: &Line) -> io::Result<()> {
    let mut file = std::fs::OpenOptions::new().append(true).open(path)?;
    file.write_all(text(line).as_bytes())?;
    file.sync_data()
}

fn text(line: &impl Serialize) -> String {
    serde_json::to_string(line).expect("the note is plain data") + "\n"
}

pub struct LiveSent {
    path: PathBuf,
    /// The second place, used only while the first cannot be written or opened.
    spare: PathBuf,
    noted: Noted,
    /// The file at `path` holds `noted`, in this many lines after the head.
    kept: Option<usize>,
    /// The one at `spare` holds it.
    spared: bool,
    /// The file at `path` has not been read yet: it could not be opened.
    closed: bool,
    /// What the last request added to the note.
    new: Runs,
}

impl LiveSent {
    /// `began`: when the settings say the noting began.
    pub fn open(config_dir: &Path, data_dir: &Path, began: Option<u64>) -> LiveSent {
        let (path, spare) = (config_dir.join("live-sent.jsonl"), data_dir.join("live-sent-spare.jsonl"));
        let lost = Noted { from: began, unsure_until: u64::MAX, ..Noted::default() };
        let main = read(&path);
        let closed = matches!(main, Found::Closed);
        let (mut noted, mut kept) = (Noted { from: began, ..Noted::default() }, None);
        // The second file does not stand for a first that is gone: it may be an old one that could not
        // be removed, or written while the first was closed, without what that held.
        let second = read(&spare);
        match (main, &second) {
            (Found::Note(n, lines), _) => (_, kept) = (noted.join(n), lines),
            (Found::Missing, Found::Missing) if began.is_none() => {}
            (Found::Closed, _) => {}
            _ => noted = lost.clone(),
        }
        match second {
            Found::Note(n, _) => (_, kept) = (noted.join(n), None),
            Found::Missing => {}
            Found::Closed => (_, kept) = (noted.join(lost), None),
        }
        // A note, and no setting: 0.5.1 ran since and dropped it, sending live and noting nothing.
        if began.is_none() && (closed || noted.from.is_some()) {
            noted.unsure_until = u64::MAX;
        }
        LiveSent { path, spare, noted, kept, spared: false, closed, new: Runs::default() }
    }

    /// What is noted. While the note cannot be opened, anything may have been sent.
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
            Found::Note(n, _) => self.noted.join(n),
            Found::Missing => self.noted.unsure_until = u64::MAX,
        }
        self.closed = false;
        // It may hold what the request under way seemed to add.
        self.new = Runs::default();
        self.changed();
    }

    /// Notes that the noting has begun: with the first batch, or again after the note was lost.
    /// `Ok` once a file holds it.
    pub fn begin(&mut self, now: u64) -> io::Result<()> {
        self.read_again();
        if self.noted.from.is_none() {
            self.noted.from = Some(now);
            self.changed();
        }
        if self.noted.unsure_until == u64::MAX {
            self.noted.unsure_until = now;
            self.changed();
        }
        self.save()
    }

    /// Notes `batch`, about to be posted at `now`.
    pub fn note(&mut self, now: u64, batch: &[String]) -> io::Result<()> {
        self.read_again();
        self.new = Runs::of(batch.iter().map(String::as_str));
        self.new.take_out(&self.noted.sent);
        if !self.new.0.is_empty() {
            self.noted.sent.join(&self.new);
            self.add(&Line::Sent(self.new.clone()));
        }
        self.begin(now)
    }

    /// The server certainly did not take the request last noted, but for the batches `gone`: what it
    /// added comes out again. What an earlier one noted stays.
    pub fn not_taken(&mut self, gone: &[String]) {
        let mut out = std::mem::take(&mut self.new);
        out.take_out(&Runs::of(gone.iter().map(String::as_str)));
        if !out.0.is_empty() {
            self.noted.sent.take_out(&out);
            self.add(&Line::NotSent(out));
        }
        // Not written, it is tried again at the next noting; until then more is noted, not less.
        let _ = self.save();
    }

    fn changed(&mut self) {
        (self.kept, self.spared) = (None, false);
    }

    /// Adds `line`, already in `noted`, to the file. If it cannot, `save` writes the whole.
    fn add(&mut self, line: &Line) {
        let kept = self.kept.filter(|lines| *lines < LINES && add_line(&self.path, line).is_ok());
        self.changed();
        self.kept = kept.map(|lines| lines + 1);
    }

    /// `Ok` once a file holds the note: the one beside the settings, or else the second.
    fn save(&mut self) -> io::Result<()> {
        if self.kept.is_some() {
            return Ok(());
        }
        let first = if self.closed { Err(io::Error::other("the note cannot be opened")) } else { write(&self.path, &self.noted) };
        match first {
            Ok(()) => {
                // Left behind, it only says what the first says.
                let _ = std::fs::remove_file(&self.spare);
                self.kept = Some(0);
                Ok(())
            }
            Err(_) if self.spared => Ok(()),
            Err(e) => {
                write(&self.spare, &self.noted).map_err(|_| e)?;
                self.spared = true;
                Ok(())
            }
        }
    }
}
