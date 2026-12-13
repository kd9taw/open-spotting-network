//! Follows the files WSJT-X or JTDX writes on this computer: its ALL.TXT, in whichever of
//! its forms the program writes, and wsjtx_log.adi. Only bytes added since reading began are
//! read, a half-written line waits for its end, and the files are only ever read: nothing
//! here opens one for writing.
//!
//! Consent and restarts (owner, 2026-12-09): reading begins at the end of each file, every
//! time; no line or contact stamped before the floor (the moment the first screen was
//! passed, or this start, whichever is later) is used; and the position reached in each file
//! is stored, and a file seen again later is never read below it.
//!
//! The files are read by a `Reader` on a thread of its own, never under the core's lock: the
//! core is handed what was read (review M7).

use std::collections::HashMap;
use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use osn_wsjtx::{parse_adif_record, parse_all_txt_line, AllTxtLine, FileError, JtdxAllTxt, LoggedQso, ProgramSettings};

/// At most this much of a file is read in one poll, so a large file appearing at once is
/// read over several.
const READ_MAX: u64 = 1 << 20;
/// A line or record longer than this is not one the programs write: it is dropped.
const PENDING_MAX: usize = 64 * 1024;
/// How far back the JTDX dial look-back reads at a time...
const LOOKBACK_CHUNK: u64 = 64 * 1024;
/// ...and at most, in each file it looks in.
const LOOKBACK_MAX: u64 = 8 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Program {
    Wsjtx,
    Jtdx,
}

impl Program {
    pub const ALL: [Program; 2] = [Program::Wsjtx, Program::Jtdx];

    /// The program's name, as it names its folders and as the operator knows it.
    pub fn name(self) -> &'static str {
        match self {
            Program::Wsjtx => "WSJT-X",
            Program::Jtdx => "JTDX",
        }
    }

    /// The program an instance is of, by the name of its folder or settings file: the
    /// program's own name, or, for one started with `--rig-name=xxx`, "WSJT-X - xxx" (WSJT-X
    /// user guide, section 16.1; JTDX the same, by its name).
    pub fn of(name: &str) -> Option<Program> {
        Program::ALL.into_iter().find(|p| name == p.name() || name.strip_prefix(p.name()).is_some_and(|r| r.len() > 3 && r.starts_with(" - ")))
    }

    /// Whether `name` is an ALL.TXT this program writes: WSJT-X's `ALL.TXT`, or its split
    /// `YYYY-ALL.TXT` and `YYYY-MM-ALL.TXT`; JTDX's monthly `yyyyMM_ALL.TXT`.
    pub(crate) fn writes_all_txt(self, name: &str) -> bool {
        let digits = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_digit());
        match self {
            Program::Wsjtx => {
                name == "ALL.TXT"
                    || name.strip_suffix("-ALL.TXT").is_some_and(|d| digits(d, 4) || d.split_once('-').is_some_and(|(y, m)| digits(y, 4) && digits(m, 2)))
            }
            Program::Jtdx => name.strip_suffix("_ALL.TXT").is_some_and(|d| digits(d, 6)),
        }
    }
}

/// Where WSJT-X and JTDX keep ALL.TXT and their logs: Qt's data location, a folder per
/// instance.
fn data_location() -> Option<PathBuf> {
    let env = |k| std::env::var_os(k).map(PathBuf::from);
    #[cfg(windows)]
    let dir = env("LOCALAPPDATA");
    #[cfg(target_os = "macos")]
    let dir = env("HOME").map(|h| h.join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let dir = env("XDG_DATA_HOME").filter(|d| d.is_absolute()).or_else(|| env("HOME").map(|h| h.join(".local/share")));
    dir
}

/// The folders of WSJT-X and JTDX on this computer, those of instances started with
/// `--rig-name` included.
pub fn found() -> Vec<(Program, PathBuf)> {
    data_location().map_or_else(Vec::new, |d| found_in(&d))
}

/// The instance folders in `location`, by name.
pub fn found_in(location: &Path) -> Vec<(Program, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(location) else { return Vec::new() };
    let mut out: Vec<(Program, PathBuf)> = entries
        .filter_map(|e| {
            let e = e.ok()?;
            let program = Program::of(e.file_name().to_str()?)?;
            e.path().is_dir().then(|| (program, e.path()))
        })
        .collect();
    out.sort_by(|a, b| a.1.cmp(&b.1));
    out
}

/// The name of the instance whose folder is `dir`: "WSJT-X", or "WSJT-X - xxx".
pub fn instance(dir: &Path) -> String {
    dir.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned())
}

/// What the settings file of the instance named `name` says, if it can be read. A file that
/// is not UTF-8 throughout is still read: the keys used are plain ASCII.
pub fn settings_for(name: &str) -> Option<ProgramSettings> {
    let bytes = std::fs::read(crate::wsjtx_ini::path_for(name)?).ok()?;
    Some(osn_wsjtx::parse_settings_ini(&String::from_utf8_lossy(&bytes)))
}

/// How one instance's files are being read: what the core needs to choose a source and to
/// tell the operator.
#[derive(Clone, Debug, PartialEq)]
pub struct FileState {
    pub program: Program,
    /// The instance's name: "WSJT-X", or "WSJT-X - xxx" for one started with `--rig-name`.
    pub name: String,
    /// When following began.
    pub since: u64,
    /// When a line was last read: one whose form is known. Bytes alone are not enough.
    pub last_read: Option<u64>,
    /// When a line that could not be read last came. `Ck` and `Vf` lines count as neither.
    pub last_unreadable: Option<u64>,
    /// JTDX: when a decode was last held back because the band was not known.
    pub last_held: Option<u64>,
}

/// Follows every instance folder it is given, on the thread that owns it.
pub struct Reader {
    data_dir: PathBuf,
    followers: Vec<Follower>,
}

impl Reader {
    /// Positions are kept in `data_dir`.
    pub fn new(data_dir: &Path) -> Reader {
        Reader { data_dir: data_dir.to_path_buf(), followers: Vec::new() }
    }

    /// Reads what was added to the files in `found` since the last poll; a folder first seen
    /// now is followed from the end of its files. Nothing stamped before `floor` is used.
    /// Gives each folder's state, with what was read from it.
    pub fn poll(&mut self, now: u64, found: &[(Program, PathBuf)], floor: u64) -> Vec<(FileState, Vec<Event>)> {
        for (program, dir) in found {
            if !self.followers.iter().any(|f| f.dir == *dir) {
                self.followers.push(Follower::open(*program, dir, floor, now, &self.data_dir));
            }
        }
        self.followers.iter_mut().map(|f| {
            let events = f.poll(now);
            (f.state(), events)
        }).collect()
    }
}

/// What was read: a line of ALL.TXT, or a logged contact.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    Line(AllTxtLine),
    Logged(LoggedQso),
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    AllTxt,
    Log,
}

struct Tail {
    id: u64,
    pos: u64,
    pending: Vec<u8>,
    /// The latest stamp read from this file.
    latest: u64,
    /// After the file was replaced or shrank, lines stamped at or before this were read
    /// already, and are not used again.
    read_through: u64,
}

impl Tail {
    fn new(id: u64, pos: u64) -> Tail {
        Tail { id, pos, pending: Vec::new(), latest: 0, read_through: 0 }
    }
}

pub struct Follower {
    program: Program,
    dir: PathBuf,
    floor: u64,
    since: u64,
    tails: HashMap<String, Tail>,
    /// Where each file was read up to, by name, with the file's identity: kept on disk.
    stored: HashMap<String, (u64, u64)>,
    positions: PathBuf,
    jtdx: JtdxAllTxt,
    last_read: Option<u64>,
    last_unreadable: Option<u64>,
    last_held: Option<u64>,
}

impl Follower {
    /// Starts following `dir` at `now`, from the end of every file in it. Nothing stamped
    /// before `floor` is used. Positions are kept in `data_dir`.
    pub fn open(program: Program, dir: &Path, floor: u64, now: u64, data_dir: &Path) -> Follower {
        let positions = data_dir.join(format!("positions-{}.json", instance(dir)));
        let stored = std::fs::read_to_string(&positions).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let mut f = Follower {
            program,
            dir: dir.to_path_buf(),
            floor: floor.max(now),
            since: now,
            tails: HashMap::new(),
            stored,
            positions,
            jtdx: JtdxAllTxt::new(),
            last_read: None,
            last_unreadable: None,
            last_held: None,
        };
        for (name, _, meta) in f.files() {
            f.tails.insert(name, Tail::new(identity(&meta), meta.len()));
        }
        f.store();
        if program == Program::Jtdx {
            f.look_back_for_dial(now);
        }
        f
    }

    pub fn program(&self) -> Program {
        self.program
    }

    /// How reading is going.
    pub fn state(&self) -> FileState {
        FileState {
            program: self.program,
            name: instance(&self.dir),
            since: self.since,
            last_read: self.last_read,
            last_unreadable: self.last_unreadable,
            last_held: self.last_held,
        }
    }

    /// The files this program writes in its folder, by name, with their kind.
    fn files(&self) -> Vec<(String, Kind, Metadata)> {
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return Vec::new() };
        let mut out: Vec<(String, Kind, Metadata)> = entries
            .filter_map(|e| {
                let e = e.ok()?;
                let name = e.file_name().into_string().ok()?;
                let kind = if name == "wsjtx_log.adi" {
                    Kind::Log
                } else if self.program.writes_all_txt(&name) {
                    Kind::AllTxt
                } else {
                    return None;
                };
                let meta = std::fs::metadata(e.path()).ok().filter(Metadata::is_file)?;
                Some((name, kind, meta))
            })
            .collect();
        // Older split and monthly files first, so lines come in the order written.
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    /// Reads what was added to each file since the last poll.
    pub fn poll(&mut self, now: u64) -> Vec<Event> {
        let mut events = Vec::new();
        let mut moved = false;
        for (name, kind, meta) in self.files() {
            let (id, len) = (identity(&meta), meta.len());
            let stored = self.stored.get(&name).copied();
            let tail = self.tails.entry(name.clone()).or_insert_with(|| {
                // A file that appeared after following began is new, and read from its
                // start; unless it is one read before, which is never read below where
                // reading stopped.
                let pos = stored.filter(|&(sid, spos)| sid == id && spos <= len).map_or(0, |(_, spos)| spos);
                Tail::new(id, pos)
            });
            if tail.id != id || len < tail.pos {
                // Replaced, or shrunk: it is read again from its start. The floor still
                // holds, and nothing stamped at or before what was read from it is used again
                // (a copy of the same file, as a sync tool or a restore leaves).
                let read_through = tail.latest.max(tail.read_through);
                *tail = Tail { read_through, ..Tail::new(id, 0) };
                moved = true;
            }
            if len == tail.pos {
                continue;
            }
            let Some(bytes) = read_from(&self.dir.join(&name), tail.pos, (len - tail.pos).min(READ_MAX)) else { continue };
            tail.pos += bytes.len() as u64;
            moved = true;
            tail.pending.extend_from_slice(&bytes);
            let pending = std::mem::take(&mut tail.pending);
            let (read_through, mut latest) = (tail.read_through, tail.latest);
            let rest = match kind {
                Kind::AllTxt => self.lines(&pending, now, read_through, &mut latest, &mut events),
                Kind::Log => self.records(&pending, read_through, &mut latest, &mut events),
            };
            let tail = self.tails.get_mut(&name).expect("just added");
            tail.latest = latest;
            tail.pending = if rest.len() > PENDING_MAX { Vec::new() } else { rest.to_vec() };
        }
        if moved {
            self.store();
        }
        events
    }

    /// The whole lines in `bytes`, read; gives back what follows the last line end. A line
    /// is used if stamped at or after the floor and after `read_through`.
    fn lines<'a>(&mut self, bytes: &'a [u8], now: u64, read_through: u64, latest: &mut u64, events: &mut Vec<Event>) -> &'a [u8] {
        let mut rest = bytes;
        while let Some(end) = rest.iter().position(|&b| b == b'\n') {
            let line = &rest[..=end];
            rest = &rest[end + 1..];
            let read = match self.program {
                Program::Wsjtx => parse_all_txt_line(line).map(Some),
                Program::Jtdx => self.jtdx.read(line, now),
            };
            let line = match read {
                Ok(Some(l)) => l,
                // A dial line.
                Ok(None) if self.jtdx.dial_known() => {
                    self.last_read = Some(now);
                    continue;
                }
                // A decode, held back: its band is not known.
                Ok(None) => {
                    self.last_held = Some(now);
                    continue;
                }
                Err(FileError::CannotRead) => {
                    self.last_unreadable = Some(now);
                    continue;
                }
                Err(_) => continue,
            };
            self.last_read = Some(now);
            let stamp = match &line {
                AllTxtLine::Rx { slot_start, .. } => *slot_start,
                AllTxtLine::Tx { t, .. } => *t,
            };
            *latest = (*latest).max(stamp);
            if stamp >= self.floor && stamp > read_through {
                events.push(Event::Line(line));
            }
        }
        rest
    }

    /// The whole records in `bytes`, read; gives back what follows the last one.
    fn records<'a>(&self, bytes: &'a [u8], read_through: u64, latest: &mut u64, events: &mut Vec<Event>) -> &'a [u8] {
        let mut rest = bytes;
        loop {
            let (used, qso) = parse_adif_record(rest);
            if used == 0 {
                return rest;
            }
            rest = &rest[used..];
            if let Ok(q) = qso {
                *latest = (*latest).max(q.time_off);
                if q.time_off >= self.floor && q.time_off > read_through {
                    events.push(Event::Logged(q));
                }
            }
        }
    }

    /// Keeps the positions on disk, written whole and then put in place, so a file cut
    /// short is never left. A failure only means a later start knows less.
    fn store(&mut self) {
        for (name, t) in &self.tails {
            self.stored.insert(name.clone(), (t.id, t.pos));
        }
        if let Ok(text) = serde_json::to_string(&self.stored) {
            if let Some(dir) = self.positions.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let new = self.positions.with_extension("json.new");
            if std::fs::write(&new, text).is_ok() {
                let _ = std::fs::rename(&new, &self.positions);
            }
        }
    }

    /// JTDX writes its dial on a line of its own, when it starts and when the dial changes,
    /// and not on a decode. So on start the month's file is read backwards for its last
    /// dial line, and then last month's, and only that line is taken: never a decode or a
    /// transmission, and nothing from it is sent (owner, 2026-12-09). It sets the band of the
    /// decodes that follow. At most the last `LOOKBACK_MAX` of each file is read.
    fn look_back_for_dial(&mut self, now: u64) {
        let (y, m) = month_of(now);
        let last_month = if m == 1 { (y - 1, 12) } else { (y, m - 1) };
        for (y, m) in [(y, m), last_month] {
            if self.dial_in(&self.dir.join(format!("{y:04}{m:02}_ALL.TXT"))) {
                return;
            }
        }
    }

    /// Whether the last dial line in the end of `path` was found, and taken.
    fn dial_in(&mut self, path: &Path) -> bool {
        let Some(mut file) = File::open(path).ok() else { return false };
        let Ok(len) = file.seek(SeekFrom::End(0)) else { return false };
        let (mut end, mut after) = (len, Vec::new());
        let stop = len.saturating_sub(LOOKBACK_MAX);
        while end > stop {
            let start = end.saturating_sub(LOOKBACK_CHUNK).max(stop);
            let mut chunk = vec![0; (end - start) as usize];
            if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut chunk).is_err() {
                return false;
            }
            chunk.extend_from_slice(&after);
            let mut lines: Vec<&[u8]> = chunk.split_inclusive(|&b| b == b'\n').collect();
            // Unless this is the file's start, the first piece is the end of a line that
            // began in the chunk before.
            let partial = if start > 0 && !lines.is_empty() { lines.remove(0).to_vec() } else { Vec::new() };
            if lines.iter().rev().any(|line| self.jtdx.take_dial_line(line)) {
                return true;
            }
            after = partial;
            end = start;
        }
        false
    }
}

/// Up to `n` bytes of `path` from `pos`.
fn read_from(path: &Path, pos: u64, n: u64) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(pos)).ok()?;
    let mut bytes = Vec::new();
    file.take(n).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

/// What tells one file from another of the same name: its inode on Unix, its creation time
/// elsewhere.
fn identity(meta: &Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    }
    #[cfg(not(unix))]
    {
        meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64)
    }
}

/// The year and month of `t`, UTC.
fn month_of(t: u64) -> (i64, i64) {
    // Howard Hinnant's civil_from_days.
    let z = (t / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m)
}
