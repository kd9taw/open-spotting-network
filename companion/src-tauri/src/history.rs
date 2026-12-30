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
//! - **Prefixes** (decision 270). A day whose transmissions show a callsign with a prefix
//!   (KH1/Q0DX) is listed under it as sent, whole, also where the day shows the plain callsign
//!   too: one part a day is kept for a callsign. It is stored under the plain callsign
//!   (decision 98), and takes no locator the plain callsign showed.
//! - **Locators** (decision 270). A day whose locator would come from today's settings is not
//!   sent until the operator has confirmed or typed one for it.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::ErrorKind;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use flate2::write::GzEncoder;
use flate2::{Compression, Crc};
use osn_wsjtx::{DayPart, GridBook, HistoryCounts, HistoryDay, HistoryDays, HistoryLine, HistoryReader, Today};
use serde::{Deserialize, Serialize};

use crate::files::Program;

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

/// `day` as parts, one per callsign: `osn_wsjtx::day_parts`, but that a callsign the day shows
/// with a prefix is listed so, to be ticked, and with no locator from its plain form.
pub fn day_parts(day: &HistoryDay, scan: &Scan, today: Today, app: &str, before: u64, tx_text: bool) -> Vec<DayPart> {
    let parts = |book: &GridBook| osn_wsjtx::day_parts(day, book, today, app, before, tx_text);
    let as_sent = |p: &DayPart| scan.prefixed.get(&(day.day, p.group.clone()));
    let mut out = parts(&scan.book);
    if out.iter().any(|p| as_sent(p).is_some()) {
        for (p, bare) in out.iter_mut().zip(parts(&GridBook::new())) {
            if let Some(group) = as_sent(p) {
                *p = DayPart { group: group.clone(), other_call: true, ..bare };
            }
        }
    }
    out
}

/// What the first reading found.
pub struct Scan {
    pub files: u64,
    pub bytes: u64,
    /// The first day with anything on it, `yyyy-MM-dd`; empty for none.
    pub from: String,
    pub book: GridBook,
    pub groups: Vec<Group>,
    /// By day and plain callsign: the callsign as sent, where that day shows it with a prefix.
    pub prefixed: BTreeMap<(u64, String), String>,
    /// The files holding lines stamped at or after `before`, which are not sent.
    pub past_before: BTreeSet<PathBuf>,
}

/// The first reading: every transmission in `files`, before `before`, for the callsigns and
/// locators, and the days under a callsign other than `my_call`. Only the callsigns each day's
/// transmissions show are kept, not the transmissions. `go` is asked before every line.
pub fn scan(files: &[PathBuf], my_call: &str, before: u64, go: &dyn Fn() -> bool) -> io::Result<Scan> {
    let mut book = GridBook::new();
    // By day, the callsigns its transmissions show, as sent; empty for a day whose show none.
    let mut calls: BTreeMap<u64, BTreeSet<String>> = BTreeMap::new();
    // A locator-shaped sender beside a plain word 1 (decision 210: RP80AB is a callsign, "Q2DX
    // JO22OI" tells a locator) is read as the reader's days read it: a callsign the day shows
    // by its place, which is already in its set, or today's.
    let mine = osn_outcome::base_call(my_call);
    let mut first: Option<u64> = None;
    let mut past_before = BTreeSet::new();
    let mut bytes = 0;
    for path in files {
        bytes += std::fs::metadata(path)?.len();
        let mut cursor = Cursor::open(path)?;
        while let Some(line) = cursor.take()? {
            asked(go)?;
            let t = time_of(&line);
            if t >= before {
                past_before.insert(path.clone());
                continue;
            }
            first = Some(first.map_or(t / DAY, |f| f.min(t / DAY)));
            if let HistoryLine::Tx(x) = &line {
                book.add(x);
                let day = calls.entry(t / DAY).or_default();
                day.extend(osn_wsjtx::tx_sender_known(&x.message, &|c| c == mine));
            }
        }
    }
    let mut groups: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new();
    let mut prefixed = BTreeMap::new();
    for (day, shown) in calls {
        let listed = listed(shown);
        let others = if listed.is_empty() { vec![String::new()] } else { listed.values().cloned().collect() };
        prefixed.extend(listed.into_iter().filter(|(plain, group)| plain != group).map(|(plain, group)| ((day, plain), group)));
        for g in others.into_iter().filter(|c| *c != mine) {
            let e = groups.entry(g).or_insert((0, day, day));
            *e = (e.0 + 1, e.1.min(day), e.2.max(day));
        }
    }
    let groups = groups.into_iter().map(|(group, (days, from, to))| Group { group, days, from: date(from), to: date(to) }).collect();
    Ok(Scan { files: files.len() as u64, bytes, from: first.map(date).unwrap_or_default(), book, groups, prefixed, past_before })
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
}

impl Cursor {
    fn open(path: &Path) -> io::Result<Cursor> {
        let mut c = Cursor { file: BufReader::new(File::open(path)?), reader: HistoryReader::new(), buf: Vec::new(), ready: VecDeque::new(), next: None };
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
            if self.file.read_until(b'\n', &mut self.buf)? == 0 {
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
pub struct Days {
    cursors: Vec<Cursor>,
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

impl Days {
    pub fn open(files: &[PathBuf], my_call: &str, before: u64, now: u64) -> io::Result<Days> {
        let cursors = files.iter().map(|p| Cursor::open(p)).collect::<io::Result<_>>()?;
        Ok(Days { cursors, my_call: my_call.to_string(), before, now, last: None, late: 0, carried: Vec::new() })
    }

    /// The next day, every file's lines of it together, or `None` at the end of them all.
    /// `go` is asked before every line.
    pub fn next_day(&mut self, go: &dyn Fn() -> bool) -> io::Result<Option<HistoryDay>> {
        loop {
            let (before, now, last) = (self.before, self.now, self.last);
            // Not used: live's (and counted if after now), or of a day already passed (counted).
            let drop = |l: &HistoryLine| {
                let t = time_of(l);
                (t >= before).then_some(t > now).or_else(|| last.is_some_and(|last| stamp_of(l) / DAY <= last).then_some(true))
            };
            for c in &mut self.cursors {
                while let Some(counted) = c.next.as_ref().and_then(drop) {
                    asked(go)?;
                    c.take()?;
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
    for n in 1..=lines.len().min(MAX_PARTS) {
        let runs = (0..n).map(|k| &lines[k * lines.len() / n..(k + 1) * lines.len() / n]);
        let pieces: Vec<Piece> = runs
            .enumerate()
            .map(|(k, run)| {
                let text: String = run.iter().flat_map(|l| [l.as_str(), "\n"]).collect();
                let mut crc = Crc::new();
                crc.update(text.as_bytes());
                (k, text.len(), gzip(text.as_bytes()), crc.sum())
            })
            .take_while(|(_, raw, gz, _)| gz.len() <= max_gz && *raw <= MAX_PART_RAW)
            .map(|(k, raw, gz, crc)| Piece { part: k as u32 + 1, of: n as u32, gz, hash: format!("{raw}:{crc:08x}") })
            .collect();
        if pieces.len() == n {
            return Some(pieces);
        }
    }
    None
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
    /// refused it for what it holds.
    pub done: BTreeMap<String, String>,
    pub ticked: BTreeSet<String>,
    /// By `<callsign as listed>/<day>`: the locator the operator gave a day that shows none.
    pub grids: BTreeMap<String, String>,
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
        self.done.get(key).is_some_and(|h| h == hash || h.strip_prefix("refused:") == Some(hash))
    }

    /// The part was taken with this length: the same day under another locator, as every
    /// locator has four characters. The server keeps the one it holds, so it is not sent again.
    pub fn has_length(&self, key: &str, hash: &str) -> bool {
        self.done.get(key).is_some_and(|h| h.split(':').next() == hash.split(':').next())
    }
}
