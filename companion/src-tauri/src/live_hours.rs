//! The note of the hours sent live (decision 273): `live-hours.json` beside the settings, read
//! only when the operator sends a trip's files, so that nothing sent as it was heard is sent
//! again as history.
//!
//! - An hour is noted before its batch is posted, never after: a batch the server took and
//!   whose reply was lost is noted too. It comes out again only when the request certainly never
//!   left ([`crate::http::NoReply`]).
//! - Its periods are listed before it is posted, in `live-posted.json` beside the outbox: that
//!   changes with every request, so it is a small file of its own, and the note is written only when
//!   something in it changes, about once an hour. They come out if the server did not take them, or
//!   once they no longer wait and are [`LATE_HALVES`] old, as a line read late makes a second batch
//!   of a period after "off" and "on" or a restart.
//! - A batch dropped unsent from an hour that is noted for others is listed by its periods
//!   (`never_sent`), so a trip without internet loses nothing of the hours it begins and ends in. A
//!   period of which anything went live, or waits to, is not: it could go twice.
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
/// How long a period posted stays listed, in half seconds: as long as a `HeardBuilder` knows one.
const LATE_HALVES: u64 = 1200;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Noted {
    /// When the noting began, Unix seconds. `None`: it has not.
    pub from: Option<u64>,
    /// The note was lost: any hour before this may have been sent.
    #[serde(default)]
    pub unsure_until: u64,
    /// Hours since 1970 holding a period sent, or about to be. In the file, hours in a row are
    /// their first and last.
    #[serde(with = "runs")]
    pub hours: BTreeSet<u64>,
    /// Periods of those hours dropped unsent.
    #[serde(default)]
    pub never_sent: BTreeSet<Period>,
    /// Periods waiting, or posted lately, that the server may have. Kept in a file of their own; read
    /// here from a note of the first form.
    #[serde(default, skip_serializing)]
    posted: BTreeSet<Period>,
}

/// Hours as `[first, last]` for those in a row, or the one hour.
mod runs {
    use std::collections::BTreeSet;

    use serde::{de::Error, Deserialize, Deserializer, Serialize, Serializer};

    #[derive(Serialize, Deserialize)]
    #[serde(untagged)]
    enum Run {
        One(u64),
        Row(u64, u64),
    }

    pub fn serialize<S: Serializer>(hours: &BTreeSet<u64>, s: S) -> Result<S::Ok, S::Error> {
        let mut rows: Vec<(u64, u64)> = Vec::new();
        for &h in hours {
            match rows.last_mut() {
                Some((_, last)) if *last + 1 == h => *last = h,
                _ => rows.push((h, h)),
            }
        }
        s.collect_seq(rows.into_iter().map(|(a, b)| if a == b { Run::One(a) } else { Run::Row(a, b) }))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeSet<u64>, D::Error> {
        let mut hours = BTreeSet::new();
        for run in Vec::<Run>::deserialize(d)? {
            let (a, b) = match run {
                Run::One(h) => (h, h),
                Run::Row(a, b) => (a, b),
            };
            // Over a hundred years in a row, or an hour no clock shows: the file is damaged.
            if a > b || b - a > 1_000_000 || b > u64::from(u32::MAX) {
                return Err(D::Error::custom("not hours"));
            }
            hours.extend(a..=b);
        }
        Ok(hours)
    }
}

/// The start in half seconds since 1970, and the band.
type Period = (u64, String);

impl Noted {
    /// Counts what `lines` hold, still waiting to go live, as sent.
    pub fn waiting(&mut self, lines: &str) {
        let periods = periods_of(lines.lines());
        self.never_sent = &self.never_sent - &periods;
        self.hours.extend(periods.iter().map(hour_of));
    }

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
    /// What was posted and not answered for, in its own file.
    posted: PathBuf,
    noted: Noted,
    /// The file at `path` holds `noted`.
    kept: bool,
    /// The one at `spare` does.
    spared: bool,
    /// The file at `path` has not been read yet: it could not be opened.
    closed: bool,
    /// What the last request added to the note.
    new: (BTreeSet<u64>, BTreeSet<Period>),
}

fn hour_of((half, _): &Period) -> u64 {
    half / 7200
}

/// The periods of `heard` batches, one JSON object a line.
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
    /// `began`: when the settings say the noting began. `next`: the batches the next request would
    /// send, which are those an earlier one may have.
    pub fn open(config_dir: &Path, data_dir: &Path, began: Option<u64>, next: &[String]) -> LiveHours {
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
        let posted = data_dir.join("live-posted.json");
        let listed = std::fs::read(&posted).ok().and_then(|bytes| serde_json::from_slice::<BTreeSet<Period>>(&bytes).ok());
        noted.posted.extend(listed.unwrap_or_else(|| periods_of(next.iter().map(String::as_str))));
        LiveHours { path, spare, posted, noted, kept, spared: false, closed, new: Default::default() }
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
        self.closed = false;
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
        let periods = periods_of(batch.iter().map(String::as_str));
        let hours: BTreeSet<u64> = periods.iter().map(hour_of).collect();
        self.new = (&hours - &self.noted.hours, &periods - &self.noted.posted);
        if !self.new.0.is_empty() || !self.noted.never_sent.is_disjoint(&periods) {
            self.changed();
        }
        self.noted.never_sent = &self.noted.never_sent - &periods;
        self.noted.hours.extend(hours);
        // What was posted and waits is in this batch: it is always the oldest that wait.
        let late = periods.last().map_or(0, |(half, _)| half.saturating_sub(LATE_HALVES));
        self.noted.posted.retain(|p| p.0 >= late || periods.contains(p));
        self.noted.posted.extend(periods);
        if !self.new.1.is_empty() {
            self.save_posted();
        }
        self.begin(now)
    }

    /// The request last noted certainly never left: what it added comes out again.
    pub fn never_left(&mut self) {
        let hours = std::mem::take(&mut self.new.0);
        if !hours.is_empty() {
            self.noted.hours = &self.noted.hours - &hours;
            self.changed();
        }
        self.not_taken(&[]);
        // Not written, it is tried again at the next noting; until then more is noted, not less.
        let _ = self.save();
    }

    /// The server said it did not take the request last noted, but for the batches `gone`. What an
    /// earlier post left listed stays so.
    pub fn not_taken(&mut self, gone: &[String]) {
        let periods = &std::mem::take(&mut self.new.1) - &periods_of(gone.iter().map(String::as_str));
        if !periods.is_empty() {
            self.noted.posted = &self.noted.posted - &periods;
            self.save_posted();
        }
    }

    /// `batches` were dropped. A period the server may have all the same is not counted as unsent.
    pub fn dropped(&mut self, batches: &[String]) {
        let periods = periods_of(batches.iter().map(String::as_str));
        let unsure = self.noted.unsure_until;
        let mut never_sent = self.noted.never_sent.clone();
        // A band's periods go oldest first. One well before the last posted comes from a clock since
        // set back, and another of the same time may have gone.
        let last = |band: &str| self.noted.posted.iter().rev().find(|p| p.1 == band).map_or(0, |p| p.0.saturating_sub(LATE_HALVES));
        never_sent.extend((&periods - &self.noted.posted).into_iter().filter(|(half, band)| half / 2 >= unsure && *half >= last(band)));
        // Of an hour of which nothing was sent, nothing need be said; the newest, and the one before
        // for a line read late, may still go on.
        let newest = never_sent.last().map_or(0, hour_of);
        never_sent.retain(|p| self.noted.hours.contains(&hour_of(p)) || hour_of(p) + 1 >= newest);
        if never_sent != self.noted.never_sent {
            self.noted.never_sent = never_sent;
            self.changed();
            // Not written, it is tried again at the next noting.
            let _ = self.save();
        }
    }

    fn changed(&mut self) {
        (self.kept, self.spared) = (false, false);
    }

    /// Not forced onto the disk: it is needed after the program stops, not after a power cut.
    fn save_posted(&self) {
        let text = serde_json::to_string(&self.noted.posted).expect("periods are plain data");
        if std::fs::write(&self.posted, text).is_err() {
            // An old list would be wrong; without one, what is sent next counts as posted.
            let _ = std::fs::remove_file(&self.posted);
        }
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
            Err(_) if self.spared => Ok(()),
            Err(e) => {
                write(&self.spare, &self.noted).map_err(|_| e)?;
                self.spared = true;
                Ok(())
            }
        }
    }
}
