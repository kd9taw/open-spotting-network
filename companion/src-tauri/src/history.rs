//! The history upload (decisions 165 and 167 e): the ALL.TXT files WSJT-X or JTDX kept on
//! this computer, read only after the operator presses "Send history", converted here into
//! one gzipped part of `heard` batches per callsign and UTC day, and posted to
//! `POST /v0/heard/history` one request every [`PACE_S`] seconds. The files' own text never
//! leaves the computer: only the batches built from them.
//!
//! - **Two readings.** The first reads every file for the operator's transmissions, which
//!   give each day's callsign and locator, and for the days and callsigns the window lists.
//!   The second reads the files side by side, a day at a time, so only one day is held in
//!   memory however large the files are. A line of a day already passed (a clock set back) is
//!   counted with the unreadable ones and not used. A line stamped at or after the moment live
//!   sending began is live's and not used either, so a line stamped in the future cannot hide
//!   the days after it; one stamped after now is counted with the unreadable ones.
//! - **Stopping.** Both readings ask before every line whether the run is still on, and stop
//!   with [`io::ErrorKind::Interrupted`] when it is not: a pause or a switch turned off stops
//!   the reading of the files as well as the sending.
//! - **The split rule.** A part is one callsign's UTC day. When its gzip is over
//!   [`MAX_PART_GZ`] (or its text over [`MAX_PART_RAW`]), its batches, in order, are cut into
//!   the fewest runs of equal count (the k-th run starts at batch k·len/n) whose every gzip
//!   fits, numbered 1 to n of n. The same batches always make the same parts.
//! - **The ledger.** `history.json` beside the outbox lists each part the server answered for,
//!   with its length and checksum, the callsigns the operator ticked and the locators the
//!   operator gave. A part listed with the same checksum is never sent again; a part that grew is
//!   sent again and the server keeps the longer.
//! - **A trip's files** (decision 273). Of a folder the operator chose, the lines of the days the
//!   operator named are taken, also after live sending began, but not what was or may have been
//!   sent live ([`Sift`]). They become batches of their own, after the usual files' in the same
//!   part. The server replaces a part by a longer one whatever either holds, so a day with a
//!   trip's lines is kept as sent ([`Kept`]), and only ever sent again with lines added.
//! - **Prefixes** (decision 270). A day whose transmissions show a callsign with a prefix
//!   (KH1/Q0DX) is listed under it as sent, whole, also where the day shows the plain callsign
//!   too: one part a day is kept for a callsign. It is stored under the plain callsign
//!   (decision 98), and takes no locator the plain callsign showed.
//! - **Locators** (decision 270). A day whose locator would come from today's settings is not
//!   sent until the operator has confirmed or typed one for it.

use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::ErrorKind;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::{Compression, Crc};
use osn_outcome::heard::HistoryBatch;
use osn_wsjtx::{DayPart, GridBook, HistoryCounts, HistoryDay, HistoryDays, HistoryLine, HistoryReader, Today};
use serde::{Deserialize, Serialize};

use crate::files::Program;
use crate::history_words;
use crate::live_hours::Noted;

/// The format every part is sent as (`?fmt=`, rev 56, decision 212): the server holds a part
/// of a higher format over one of a lower, whatever their lengths, so a day 0.4.0 sent as
/// format 1 is replaced even where this version sends less of it. A transmitting slot carries
/// the message and audio offset only while "Send contact outcomes" is on.
pub const FORMAT: u32 = 2;

/// One request every this many seconds.
pub const PACE_S: u64 = 2;
/// The server's limits on one part (`src/heard-history.ts`): gzipped, unzipped, and parts of a day.
pub const MAX_PART_GZ: usize = 4 * 1024 * 1024;
pub const MAX_PART_RAW: usize = 16 * 1024 * 1024;
pub const MAX_PARTS: usize = 64;

const DAY: u64 = 86_400;

/// Days since 1970 as `yyyy-MM-dd`.
pub fn date(day: u64) -> String {
    osn_wsjtx::civil_date(day)
}

/// The day a date typed as `yyyy-MM-dd` names, if there is such a day.
pub fn day_of(typed: &str) -> Option<u64> {
    let year: u64 = typed.get(..4)?.parse().ok()?;
    let from = year.checked_sub(1970)? * 365;
    // Leap days up to then put the year's first day at most this much later.
    (from..from + year / 4 + 366).find(|d| date(*d) == typed)
}

/// The ALL.TXT files in each program folder in `found`, in path order.
pub fn all_txt_files(found: &[(Program, PathBuf)]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = found
        .iter()
        .flat_map(|(program, dir)| {
            std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .filter(|e| e.file_name().to_str().is_some_and(|n| program.writes_all_txt(n)) && e.path().is_file())
                .map(|e| e.path())
        })
        .collect();
    out.sort();
    // The chosen folder may be one of the usual ones.
    out.dedup();
    out
}

/// The folder the operator chose and the folders directly in it, each read for the files of
/// both programs (decision 270).
pub fn chosen_folders(dir: &Path) -> Vec<(Program, PathBuf)> {
    let inside = std::fs::read_dir(dir).into_iter().flatten().filter_map(Result::ok).map(|e| e.path()).filter(|p| p.is_dir());
    std::iter::once(dir.to_path_buf()).chain(inside).flat_map(|d| Program::ALL.map(|p| (p, d.clone()))).collect()
}

/// A locator the operator typed, as it is sent: four characters. `None` when it is not a
/// locator of four or six.
pub fn four_characters(typed: &str) -> Option<String> {
    let typed = typed.trim();
    crate::settings::is_locator(typed).then(|| typed[..4].to_ascii_uppercase())
}

/// One callsign whose days are skipped unless ticked.
#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    /// The callsign, as sent where it has a prefix, or empty for days whose transmissions show none.
    pub group: String,
    pub days: u64,
    pub from: String,
    pub to: String,
}

/// Whether `call`, as sent, has a prefix before the plain callsign: KH1/Q0DX, not Q0DX/P.
fn prefixed(call: &str) -> bool {
    call.contains('/') && call.split('/').next() != Some(osn_outcome::base_call(call).as_str())
}

/// What each callsign of one day is listed under, by plain callsign, given every callsign the
/// day's transmissions show as sent: the form or forms with a prefix if any, else itself.
fn listed(sent_as: BTreeSet<String>) -> BTreeMap<String, String> {
    let mut forms: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for call in sent_as {
        let with_prefix = forms.entry(osn_outcome::base_call(&call)).or_default();
        if prefixed(&call) {
            with_prefix.push(call);
        }
    }
    forms.into_iter().map(|(plain, f)| if f.is_empty() { (plain.clone(), plain) } else { (plain, f.join(", ")) }).collect()
}

/// A folder of files the operator chose, and the first and last UTC day of the trip.
#[derive(Clone, Debug, PartialEq)]
pub struct Trip {
    pub dir: PathBuf,
    pub first: u64,
    pub last: u64,
}

/// The longest trip, in days.
const TRIP_DAYS: u64 = 366;

/// The folder the operator typed, with the first and last UTC day of the trip (decision 273), or
/// none for an empty box. Its files are only looked for here, not read.
pub fn trip(typed: &str, first: &str, last: &str) -> Result<Option<Trip>, String> {
    // Windows' "Copy as path" puts the path in quotes.
    let path = typed.trim().trim_matches('"');
    if path.is_empty() {
        return Ok(None);
    }
    let dir = PathBuf::from(path);
    if !dir.is_dir() {
        return Err(history_words::no_folder(path));
    }
    if all_txt_files(&chosen_folders(&dir)).is_empty() {
        return Err(history_words::no_files_in(path));
    }
    let (first, last) = day_of(first.trim()).zip(day_of(last.trim())).ok_or(history_words::NEED_DATES)?;
    if first > last {
        return Err(history_words::DATES_REVERSED.to_string());
    }
    if last - first >= TRIP_DAYS {
        return Err(history_words::TRIP_TOO_LONG.to_string());
    }
    Ok(Some(Trip { dir, first, last }))
}

/// The newest lines of a trip are left for a later press: live may be about to send them.
const LIVE_MAY_YET_S: u64 = 3600;

/// What becomes of a line in the chosen folder.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Verdict {
    Taken,
    /// Outside the trip's days: as if it were not there.
    Outside,
    /// In the usual files, from before live began: it goes with them.
    Usual,
    /// Sent live, waiting to be, or perhaps sent.
    Live,
    /// As `Live`, only because the note of the hours was lost.
    Unsure,
}

/// Which lines of a trip's files are taken (decision 273). After live sending began: not a line
/// of an hour sent live, or waiting to be, that the usual files hold too, and none of such an
/// hour the usual files do not hold whole, as nobody can tell then which were sent. Nor a line
/// the usual files hold from before the hours were noted.
pub struct Sift {
    from: u64,
    to: u64,
    /// Where live sending began.
    before: u64,
    noted: Noted,
    /// Every line of the usual files on the trip's days, by [`line_key`].
    usual: HashSet<u64>,
    /// The hours the usual files hold whole: not one a file begins in, as it may have been
    /// erased in that hour.
    whole: BTreeSet<u64>,
}

impl Sift {
    /// `noted`: the hours sent live, with those still waiting.
    pub fn new(trip: &Trip, before: u64, noted: Noted, now: u64) -> Sift {
        let to = ((trip.last + 1) * DAY).min(now.saturating_sub(LIVE_MAY_YET_S));
        Sift { from: trip.first * DAY, to, before, noted, usual: HashSet::new(), whole: BTreeSet::new() }
    }

    fn judge(&self, line: &HistoryLine) -> Verdict {
        let t = time_of(line);
        if !(self.from..self.to).contains(&t) {
            return Verdict::Outside;
        }
        let usual = self.usual.contains(&line_key(line));
        if t < self.before {
            return if usual { Verdict::Usual } else { Verdict::Taken };
        }
        let (half, band) = slot_of(line);
        if self.noted.never_sent.contains(&(half, band.to_string())) {
            return Verdict::Taken;
        }
        let sent = self.noted.hours.contains(&(t / 3600));
        if sent || t < self.noted.unsure_until {
            let left = usual || !self.whole.contains(&(t / 3600));
            return if !left { Verdict::Taken } else if sent { Verdict::Live } else { Verdict::Unsure };
        }
        if usual && self.noted.from.is_none_or(|from| t < from) { Verdict::Live } else { Verdict::Taken }
    }
}

/// A line's slot, band and message.
fn line_key(line: &HistoryLine) -> u64 {
    let mut h = DefaultHasher::new();
    match line {
        HistoryLine::Decode(d) => (false, slot_of(line), &d.message).hash(&mut h),
        HistoryLine::Tx(x) => (true, slot_of(line), &x.message).hash(&mut h),
    }
    h.finish()
}

/// `day` as parts, one per callsign: `osn_wsjtx::day_parts`, but that a callsign the day shows
/// with a prefix is listed so, to be ticked, and with no locator from its plain form.
pub fn day_parts(day: &HistoryDay, shown: &Shown, today: Today, app: &str, before: u64, tx_text: bool) -> Vec<DayPart> {
    let parts = |book: &GridBook| osn_wsjtx::day_parts(day, book, today, app, before, tx_text);
    let as_sent = |p: &DayPart| shown.prefixed.get(&(day.day, p.group.clone()));
    let mut out = parts(&shown.book);
    if out.iter().any(|p| as_sent(p).is_some()) {
        for (p, bare) in out.iter_mut().zip(parts(&GridBook::new())) {
            if let Some(group) = as_sent(p) {
                *p = DayPart { group: group.clone(), other_call: true, ..bare };
            }
        }
    }
    out
}

/// What the transmissions of some files show.
#[derive(Default)]
pub struct Shown {
    pub book: GridBook,
    /// By day and plain callsign: the callsign as sent, where that day shows it with a prefix.
    pub prefixed: BTreeMap<(u64, String), String>,
    /// By day, the callsigns its transmissions show, as sent; empty for a day whose show none.
    calls: BTreeMap<u64, BTreeSet<String>>,
}

impl Shown {
    // A locator-shaped sender beside a plain word 1 (decision 210: RP80AB is a callsign, "Q2DX
    // JO22OI" tells a locator) is read as the reader's days read it: a callsign the day shows
    // by its place, which is already in its set, or today's.
    fn add(&mut self, line: &HistoryLine, mine: &str) {
        if let HistoryLine::Tx(x) = line {
            self.book.add(x);
            let day = self.calls.entry(time_of(line) / DAY).or_default();
            day.extend(osn_wsjtx::tx_sender_known(&x.message, &|c| c == mine));
        }
    }

    /// The days each callsign is listed for.
    fn list(&mut self, groups: &mut BTreeMap<String, BTreeSet<u64>>) {
        for (day, shown) in std::mem::take(&mut self.calls) {
            let listed = listed(shown);
            let calls = if listed.is_empty() { vec![String::new()] } else { listed.values().cloned().collect() };
            self.prefixed.extend(listed.into_iter().filter(|(plain, group)| plain != group).map(|(plain, group)| ((day, plain), group)));
            for call in calls {
                groups.entry(call).or_default().insert(day);
            }
        }
    }
}

/// What the first reading found.
pub struct Scan {
    pub files: u64,
    pub bytes: u64,
    /// The first day with anything on it, `yyyy-MM-dd`; empty for none.
    pub from: String,
    /// The usual files' transmissions, and the trip's.
    pub usual: Shown,
    pub trip: Shown,
    pub groups: Vec<Group>,
    /// Hours the usual files hold lines of from after live sending began.
    pub hours_after: BTreeSet<u64>,
    /// Lines of the trip's days left out as sent live, or perhaps.
    pub left_out: u64,
    /// Some of them only because the note of the hours sent live was lost.
    pub unsure: bool,
}

/// The first reading: every transmission in `files`, before `before`, for the callsigns and
/// locators, and the days under a callsign other than `my_call`. Only the callsigns each day's
/// transmissions show are kept, not the transmissions. Then the same of the `trip`'s files, for
/// the lines its [`Sift`] takes, which learns here what the usual files hold. `go` is asked
/// before every line.
pub fn scan(files: &[PathBuf], mut trip: Option<(&[PathBuf], &mut Sift)>, my_call: &str, before: u64, go: &dyn Fn() -> bool) -> io::Result<Scan> {
    let mine = osn_outcome::base_call(my_call);
    let all: BTreeSet<&PathBuf> = files.iter().chain(trip.iter().flat_map(|(f, _)| f.iter())).collect();
    let mut bytes = 0;
    for path in &all {
        bytes += std::fs::metadata(path)?.len();
    }
    let (mut usual, mut of_trip) = (Shown::default(), Shown::default());
    let mut first: Option<u64> = None;
    let mut found = |t: u64| first = Some(first.map_or(t / DAY, |f| f.min(t / DAY)));
    let (mut hours_after, mut begins) = (BTreeSet::new(), BTreeSet::new());
    for path in files {
        let mut cursor = Cursor::open(path, false)?;
        begins.extend(cursor.next.as_ref().map(|l| time_of(l) / 3600));
        while let Some(line) = cursor.take()? {
            asked(go)?;
            let t = time_of(&line);
            if let Some((_, sift)) = trip.as_mut().filter(|(_, s)| (s.from..s.to).contains(&t)) {
                sift.usual.insert(line_key(&line));
            }
            if t >= before {
                hours_after.insert(t / 3600);
                continue;
            }
            found(t);
            usual.add(&line, &mine);
        }
    }
    let (mut left_out, mut unsure) = (0, false);
    if let Some((files, sift)) = trip {
        sift.whole = hours_after.difference(&begins).copied().collect();
        for path in files {
            let mut cursor = Cursor::open(path, true)?;
            while let Some(line) = cursor.take()? {
                asked(go)?;
                let verdict = sift.judge(&line);
                left_out += u64::from(matches!(verdict, Verdict::Live | Verdict::Unsure));
                unsure |= verdict == Verdict::Unsure;
                if verdict == Verdict::Taken {
                    found(time_of(&line));
                    of_trip.add(&line, &mine);
                }
            }
        }
    }
    let mut groups = BTreeMap::new();
    usual.list(&mut groups);
    of_trip.list(&mut groups);
    let ends = |days: &BTreeSet<u64>| (date(*days.first().expect("a day")), date(*days.last().expect("a day")));
    let groups = groups
        .into_iter()
        .filter(|(call, _)| *call != mine)
        .map(|(group, days)| {
            let (from, to) = ends(&days);
            Group { group, days: days.len() as u64, from, to }
        })
        .collect();
    Ok(Scan { files: all.len() as u64, bytes, from: first.map(date).unwrap_or_default(), usual, trip: of_trip, groups, hours_after, left_out, unsure })
}

/// The days before today whose lines, of the hours `hours_after` live began, were never sent:
/// none of a day's hours was, since the hours are noted.
pub fn days_not_live(hours_after: &BTreeSet<u64>, noted: &Noted, now: u64) -> BTreeSet<u64> {
    let Some(from) = noted.from else { return BTreeSet::new() };
    let sent: BTreeSet<u64> = noted.hours.iter().map(|h| h / 24).collect();
    let since = from.max(noted.unsure_until) / 3600;
    hours_after.iter().filter(|h| **h > since).map(|h| h / 24).filter(|d| *d < now / DAY && !sent.contains(d)).collect()
}

/// `Interrupted` when `go` says the run is no longer on.
fn asked(go: &dyn Fn() -> bool) -> io::Result<()> {
    if go() {
        Ok(())
    } else {
        Err(io::Error::new(ErrorKind::Interrupted, "paused"))
    }
}

fn time_of(line: &HistoryLine) -> u64 {
    match line {
        HistoryLine::Decode(d) => d.slot_start,
        // Its slot's start, which may be the next second, or the next day's first second.
        HistoryLine::Tx(x) => x.slot_half() / 2,
    }
}

/// The slot, in half seconds since 1970, and band of a line.
fn slot_of(line: &HistoryLine) -> (u64, &'static str) {
    match line {
        HistoryLine::Decode(d) => (d.slot_half().unwrap_or(2 * d.slot_start), d.band),
        HistoryLine::Tx(x) => (x.slot_half(), x.band),
    }
}

/// The second the line is stamped with, which orders the file: a transmission keyed a second
/// before midnight is written among that day's lines, and a late decode of the day's last slot
/// may follow it.
fn stamp_of(line: &HistoryLine) -> u64 {
    match line {
        HistoryLine::Decode(d) => d.slot_start,
        HistoryLine::Tx(x) => x.t,
    }
}

/// One file, read a line at a time.
struct Cursor {
    file: BufReader<File>,
    reader: HistoryReader,
    buf: Vec<u8>,
    /// Lines the reader gave that are not yet taken, in order.
    ready: VecDeque<HistoryLine>,
    next: Option<HistoryLine>,
    /// A copy, which may end in the middle of a line: a last line without its end is dropped.
    copy: bool,
}

impl Cursor {
    fn open(path: &Path, copy: bool) -> io::Result<Cursor> {
        let mut c = Cursor { file: BufReader::new(File::open(path)?), reader: HistoryReader::new(), buf: Vec::new(), ready: VecDeque::new(), next: None, copy };
        c.advance()?;
        Ok(c)
    }

    /// Reads up to the next line that is a decode or a transmission.
    fn advance(&mut self) -> io::Result<()> {
        loop {
            self.next = self.ready.pop_front();
            if self.next.is_some() {
                return Ok(());
            }
            self.buf.clear();
            if self.file.read_until(b'\n', &mut self.buf)? == 0 || self.copy && self.buf.last() != Some(&b'\n') {
                return Ok(());
            }
            self.ready.extend(self.reader.read(&self.buf));
        }
    }

    fn take(&mut self) -> io::Result<Option<HistoryLine>> {
        let line = self.next.take();
        if line.is_some() {
            self.advance()?;
        }
        Ok(line)
    }

    /// The day of the next line's stamp: the files are read a day of stamps at a time.
    fn day(&self) -> Option<u64> {
        self.next.as_ref().map(|l| stamp_of(l) / DAY)
    }
}

/// The second reading: the files side by side, one UTC day at a time.
pub struct Days<'a> {
    cursors: Vec<Cursor>,
    /// For a trip's files: which lines are taken.
    sift: Option<&'a Sift>,
    /// The slots and bands of the lines of the day last given that its `sift` left out.
    pub left: HashSet<(u64, &'static str)>,
    my_call: String,
    /// Lines stamped at or after this are live's, and not used.
    before: u64,
    /// Lines stamped after this cannot be right, and are counted.
    now: u64,
    last: Option<u64>,
    late: u64,
    /// Transmissions read with one day's stamps whose slot is the next day's.
    carried: Vec<HistoryLine>,
}

impl<'a> Days<'a> {
    pub fn open(files: &[PathBuf], my_call: &str, before: u64, now: u64) -> io::Result<Days<'a>> {
        Days::of(files, false, my_call, before, now)
    }

    fn of(files: &[PathBuf], copies: bool, my_call: &str, before: u64, now: u64) -> io::Result<Days<'a>> {
        let cursors = files.iter().map(|p| Cursor::open(p, copies)).collect::<io::Result<_>>()?;
        Ok(Days { cursors, sift: None, left: HashSet::new(), my_call: my_call.to_string(), before, now, last: None, late: 0, carried: Vec::new() })
    }

    /// The days of a trip's files, holding only the lines `sift` takes.
    pub fn of_trip(files: &[PathBuf], sift: &'a Sift, my_call: &str, now: u64) -> io::Result<Days<'a>> {
        Ok(Days { sift: Some(sift), ..Days::of(files, true, my_call, u64::MAX, now)? })
    }

    /// The next day, every file's lines of it together, or `None` at the end of them all.
    /// `go` is asked before every line.
    pub fn next_day(&mut self, go: &dyn Fn() -> bool) -> io::Result<Option<HistoryDay>> {
        let past = self.last.map_or(0, |d| d + 1);
        self.left.retain(|(t, _)| t / 2 / DAY >= past);
        loop {
            let (before, now, last, sift) = (self.before, self.now, self.last, self.sift);
            let judged = |l: &HistoryLine| sift.map_or(Verdict::Taken, |s| s.judge(l));
            // Not used: live's (and counted if after now), or of a day already passed (counted).
            // Of a trip's files, not taken.
            let drop = |l: &HistoryLine| {
                let t = time_of(l);
                if judged(l) != Verdict::Taken {
                    return Some(false);
                }
                (t >= before).then_some(t > now).or_else(|| last.is_some_and(|last| stamp_of(l) / DAY <= last).then_some(true))
            };
            // A slot heard, though the line is not sent here: it was not silent.
            let heard = |l: &HistoryLine, left: &mut HashSet<(u64, &'static str)>| {
                if !matches!(judged(l), Verdict::Taken | Verdict::Outside) {
                    left.insert(slot_of(l));
                }
            };
            for c in &mut self.cursors {
                while let Some(counted) = c.next.as_ref().and_then(drop) {
                    asked(go)?;
                    let line = c.take()?.expect("a line is waiting");
                    heard(&line, &mut self.left);
                    self.late += u64::from(counted);
                }
            }
            let carried = self.carried.iter().map(|l| time_of(l) / DAY).min();
            let Some(day) = self.cursors.iter().filter_map(Cursor::day).chain(carried).min() else { return Ok(None) };
            let mut days = HistoryDays::new();
            let (now_due, later): (Vec<_>, Vec<_>) = std::mem::take(&mut self.carried).into_iter().partition(|l| time_of(l) / DAY == day);
            self.carried = later;
            now_due.into_iter().for_each(|l| days.add(l));
            for c in &mut self.cursors {
                while c.day() == Some(day) {
                    asked(go)?;
                    let line = c.take()?.expect("a line is waiting");
                    heard(&line, &mut self.left);
                    match drop(&line) {
                        Some(counted) => self.late += u64::from(counted),
                        None if time_of(&line) / DAY > day => self.carried.push(line),
                        None => days.add(line),
                    }
                }
            }
            self.last = Some(day);
            // Every line of the day has been read, and the first of the next, which settles the
            // decodes held at the day's end: the day's count of those left out is complete.
            let left = self.cursors.iter().map(|c| c.reader.left_on(day)).sum();
            if let Some(d) = days.finish(&self.my_call).pop() {
                return Ok(Some(osn_wsjtx::HistoryDay { left, ..d }));
            }
            // The day's stamps held only transmissions of the next day's first slot: go on.
        }
    }

    /// Lines read that were not used: not shaped as any writer writes them, or without the
    /// date, dial or slot they need, or of a day already passed, or stamped after now.
    pub fn unreadable(&self) -> u64 {
        let sum = |c: &HistoryCounts| c.unreadable + c.no_context + c.ambiguous_date + c.off_grid + c.dial_unsure;
        self.cursors.iter().map(|c| sum(&c.reader.counts())).sum::<u64>() + self.late
    }
}

/// One request's body: part `part` of `of` of a day, gzipped.
#[derive(Clone, Debug, PartialEq)]
pub struct Piece {
    pub part: u32,
    pub of: u32,
    pub gz: Vec<u8>,
    /// Its text's length and checksum, as the ledger keeps it.
    pub hash: String,
}

/// `lines` as gzipped parts by the split rule (module notes), each gzip at most `max_gz`;
/// `None` when not even one batch to a part fits.
pub fn pack(lines: &[String], max_gz: usize) -> Option<Vec<Piece>> {
    pack_unless(lines, max_gz, &|_| false)
}

/// As `pack`, in the fewest parts `held` does not say no to.
pub fn pack_unless(lines: &[String], max_gz: usize, held: &dyn Fn(&[Piece]) -> bool) -> Option<Vec<Piece>> {
    for n in 1..=lines.len().min(MAX_PARTS) {
        let runs = (0..n).map(|k| &lines[k * lines.len() / n..(k + 1) * lines.len() / n]);
        let pieces: Vec<Piece> = runs
            .enumerate()
            .map(|(k, run)| (k, text_of(run)))
            .map(|(k, text)| (k, text.len(), gzip(text.as_bytes()), hash_of(&text)))
            .take_while(|(_, raw, gz, _)| gz.len() <= max_gz && *raw <= MAX_PART_RAW)
            .map(|(k, _, gz, hash)| Piece { part: k as u32 + 1, of: n as u32, gz, hash })
            .collect();
        if pieces.len() == n && !held(&pieces) {
            return Some(pieces);
        }
    }
    None
}

fn text_of(lines: &[String]) -> String {
    lines.iter().flat_map(|l| [l.as_str(), "\n"]).collect()
}

/// A text's length and checksum.
fn hash_of(text: &str) -> String {
    let mut crc = Crc::new();
    crc.update(text.as_bytes());
    format!("{}:{:08x}", text.len(), crc.sum())
}

/// Batches as they are sent, one JSON object a line.
pub fn json_lines(batches: &[HistoryBatch]) -> Vec<String> {
    batches.iter().map(|b| serde_json::to_string(b).expect("batches are plain data")).collect()
}

/// Takes out of `batches` each empty slot that `heard` lists: silence is inferred from the
/// lines taken, and there was one more.
pub fn without_false_silence(batches: &mut Vec<HistoryBatch>, heard: &HashSet<(u64, &'static str)>) {
    let empty = |s: &osn_outcome::heard::HeardSlot| s.dec.as_ref().is_some_and(Vec::is_empty);
    for b in batches.iter_mut().map(|b| &mut b.batch) {
        let band = b.band.clone();
        b.slots.retain(|s| !(empty(s) && heard.iter().any(|(t, on)| *t == s.t_half && *on == band)));
    }
    batches.retain(|b| !b.batch.slots.is_empty());
}

/// A day with a trip's lines as it was last sent, or was about to be: the server keeps only the
/// longer of two versions, so the next one is this with lines added.
pub struct Kept {
    path: PathBuf,
    /// Its batches, one JSON object a line. Empty when there is no such day.
    pub lines: Vec<String>,
    /// The file is there but cannot be read.
    pub damaged: bool,
}

/// A kept day is deleted this long after it was last sent.
pub const KEEP_COPY_S: u64 = 30 * DAY;

fn copies_in(data_dir: &Path) -> PathBuf {
    data_dir.join("history-trips")
}

/// The day a file in that folder is the copy of, as the ledger names it: `<callsign>-<date>.gz`,
/// or `.new` for one whose writing was cut off. `None` for a file this program did not make.
fn copy_of(name: &str) -> Option<String> {
    let (call, date) = name.strip_suffix(".gz").or(name.strip_suffix(".new"))?.split_once('-')?;
    let call = call.replace('_', "/");
    (osn_outcome::is_amateur_call(&call) && day_of(date).is_some()).then(|| format!("{call}/{date}"))
}

/// Deletes the kept days last sent [`KEEP_COPY_S`] or longer before `now`, by the ledger's times.
/// The ledger then says of each only that the server may hold it with a trip's lines. Says whether
/// the ledger changed. Nothing but a plain file of this program's own is touched, and nothing at
/// all where the folder is a link to another.
pub fn forget_old_copies(data_dir: &Path, ledger: &mut Ledger, now: u64) -> bool {
    let dir = copies_in(data_dir);
    if !std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
        return false;
    }
    let mut changed = false;
    for file in std::fs::read_dir(dir).into_iter().flatten().filter_map(Result::ok) {
        // The type is the entry's own: a link is not followed.
        let Some(day) = file.file_name().to_str().and_then(copy_of).filter(|_| file.file_type().is_ok_and(|t| t.is_file())) else { continue };
        if !ledger.copies.contains_key(&day) {
            // The ledger was lost: its thirty days begin now.
            ledger.copies.insert(day.clone(), now);
            changed = true;
        }
        if now >= ledger.copies[&day].saturating_add(KEEP_COPY_S) && std::fs::remove_file(file.path()).is_ok() {
            ledger.trips.entry(day).or_default();
            changed = true;
        }
    }
    changed
}

impl Kept {
    pub fn open(data_dir: &Path, call: &str, date: &str) -> Kept {
        let path = copies_in(data_dir).join(format!("{}-{date}.gz", call.replace('/', "_")));
        let mut text = String::new();
        let read = File::open(&path).and_then(|f| GzDecoder::new(f).read_to_string(&mut text));
        let damaged = read.is_err_and(|e| e.kind() != ErrorKind::NotFound);
        Kept { path, lines: if damaged { Vec::new() } else { text.lines().map(str::to_string).collect() }, damaged }
    }

    pub fn save(&self, lines: &[String]) -> io::Result<()> {
        std::fs::create_dir_all(self.path.parent().expect("a file in a folder"))?;
        let new = self.path.with_extension("new");
        std::fs::write(&new, gzip(text_of(lines).as_bytes()))?;
        std::fs::rename(new, &self.path)
    }

    /// Whether it holds the text of a transmission.
    pub fn holds_text(&self) -> bool {
        self.slots().any(|(_, s)| s.get("msg").is_some())
    }

    fn slots(&self) -> impl Iterator<Item = (String, serde_json::Value)> + '_ {
        let batches = self.lines.iter().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok());
        batches.flat_map(|b| {
            let band = b["band"].as_str().unwrap_or_default().to_string();
            b["slots"].as_array().cloned().unwrap_or_default().into_iter().map(move |s| (band.clone(), s))
        })
    }

    /// What of `batches` it does not hold, by slot, band and message; a transmission by its slot
    /// and band. Nothing where only silence would be new.
    pub fn not_held(&self, batches: &[HistoryBatch]) -> Vec<HistoryBatch> {
        let (mut slots, mut lines) = (HashSet::new(), HashSet::new());
        for (band, s) in self.slots() {
            let at = ((s["t"].as_f64().unwrap_or_default() * 2.0) as u64, band, s["tx"] == true);
            lines.extend(s["dec"].as_array().into_iter().flatten().filter_map(|d| Some((at.clone(), d["msg"].as_str()?.to_string()))));
            slots.insert(at);
        }
        let mut out = Vec::new();
        for b in batches {
            let (mut b, mut any) = (b.clone(), false);
            let band = b.batch.band.clone();
            b.batch.slots.retain_mut(|s| {
                let at = (s.t_half, band.clone(), s.tx);
                let known = slots.contains(&at);
                let Some(dec) = s.dec.as_mut().filter(|d| !d.is_empty()) else {
                    any |= s.tx && !known;
                    return !known;
                };
                dec.retain(|d| !lines.contains(&(at.clone(), d.msg.clone())));
                any |= !dec.is_empty();
                !dec.is_empty()
            });
            if any {
                out.push(b);
            }
        }
        out
    }
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    // The default header has no name and a zero time, so the same text makes the same bytes.
    let mut e = GzEncoder::new(Vec::new(), Compression::default());
    e.write_all(bytes).expect("writing to memory");
    e.finish().expect("writing to memory")
}

/// What has been sent, and which callsigns are ticked: `history.json` in the data folder.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Ledger {
    /// By `<callsign>/<day>.<part>of<of>`: the part's hash, after `refused:` when the server
    /// refused it for what it holds, or `longer:` when the server kept another version it holds.
    pub done: BTreeMap<String, String>,
    pub ticked: BTreeSet<String>,
    /// By `<callsign as listed>/<day>`: the locator the operator gave a day that shows none.
    pub grids: BTreeMap<String, String>,
    /// By `<callsign>/<day>`: the hash of the whole day as last answered for, where it was sent
    /// with a trip's lines ([`Kept`]).
    pub trips: BTreeMap<String, String>,
    /// By the same: when the copy kept of it was last sent, Unix seconds.
    pub copies: BTreeMap<String, u64>,
}

impl Ledger {
    fn path(dir: &Path) -> PathBuf {
        dir.join("history.json")
    }

    /// The ledger kept in `dir`, or an empty one. Reading it reads nothing of WSJT-X's.
    pub fn load(dir: &Path) -> Ledger {
        std::fs::read_to_string(Self::path(dir)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    /// Written whole to a new file and moved into place, so a stop part-way leaves the old one.
    pub fn save(&self, dir: &Path) -> io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join("history.json.new");
        std::fs::write(&tmp, serde_json::to_string(self).expect("the ledger is plain data"))?;
        std::fs::rename(tmp, Self::path(dir))
    }

    /// The part was answered for with this content: sent, held already, or refused.
    pub fn has(&self, key: &str, hash: &str) -> bool {
        self.done.get(key).is_some_and(|h| h == hash || h.strip_prefix("refused:").or(h.strip_prefix("longer:")) == Some(hash))
    }

    /// Whether what the server holds of `day` (`<callsign>/<day>`) is exactly `pieces`, or for
    /// a day that shows no locator (`settings`) the same under another; also when it holds nothing.
    pub fn holds_only(&self, day: &str, pieces: &[Piece], settings: bool) -> bool {
        let mut listed = self.pieces_of(day).peekable();
        listed.peek().is_none()
            || pieces.len() == self.pieces_of(day).count()
                && pieces.iter().all(|p| {
                    let key = format!("{day}.{}of{}", p.part, p.of);
                    self.done.get(&key) == Some(&p.hash) || settings && self.has_length(&key, &p.hash)
                })
    }

    /// Whether `day` was sent in this many parts holding something else: the server compares
    /// part by part, so a day in several parts goes in another number of them.
    pub fn split_so(&self, day: &str, pieces: &[Piece]) -> bool {
        let of = format!("of{}", pieces.len());
        pieces.len() > 1 && self.pieces_of(day).any(|(key, hash)| key.ends_with(&of) && !pieces.iter().any(|p| key == &format!("{day}.{}of{}", p.part, p.of) && *hash == p.hash))
    }

    fn pieces_of<'a>(&'a self, day: &str) -> impl Iterator<Item = (&'a String, &'a String)> + use<'a> {
        let day = format!("{day}.");
        self.done.iter().filter(move |(key, _)| key.starts_with(&day))
    }

    /// The day was answered for as these lines, with a trip's among them.
    pub fn has_trip(&self, day: &str, lines: &[String]) -> bool {
        self.trips.get(day) == Some(&hash_of(&text_of(lines)))
    }

    pub fn trip_sent(&mut self, day: &str, lines: &[String]) {
        self.trips.insert(day.to_string(), hash_of(&text_of(lines)));
    }

    /// The part was taken with this length: the same day under another locator, as every
    /// locator has four characters. The server keeps the one it holds, so it is not sent again.
    pub fn has_length(&self, key: &str, hash: &str) -> bool {
        self.done.get(key).is_some_and(|h| h.split(':').next() == hash.split(':').next())
    }
}
