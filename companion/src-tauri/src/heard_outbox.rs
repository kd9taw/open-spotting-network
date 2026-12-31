//! `heard` batches waiting to be sent: one JSON line each in `heard.jsonl`, posted as they
//! are to `POST /v0/heard`. The file outlives a restart, and a batch leaves it once the
//! server has answered for it: taken, or refused for what it is. A batch the server holds
//! back for a limit, or that could not be sent, stays and is sent again later.

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use osn_outcome::heard::{HeardBatch, OLDEST_S};

use crate::http::Reply;

/// Batches in one request: the server takes at most 15 (`src/heard.ts`).
pub const PER_REQUEST: usize = 15;
/// A request's body is kept under the server's 64 KB cap. A single batch over it is sent
/// alone, and the server refuses it.
pub const MAX_BODY: usize = 60_000;
/// The most batches kept waiting; past it the oldest are dropped.
pub const MAX_BATCHES: usize = 2_000;
/// A batch holding a period older than this is dropped unsent: the server refuses anything
/// over seven days old, and an hour is left for it to be sent.
pub const MAX_AGE_S: u64 = OLDEST_S - 3600;

/// What became of a request the server answered for.
#[derive(Debug, Default, PartialEq)]
pub struct Settled {
    /// Batches the server took, and the periods and messages in them.
    pub taken: u64,
    pub slots: u64,
    pub decodes: u64,
    /// Batches refused for what they are, and removed.
    pub refused: u64,
    /// The status of a request refused as a whole for what it holds.
    pub status: Option<u16>,
}

/// Why batches are still waiting after a request.
#[derive(Debug, PartialEq)]
pub enum Kept {
    /// The server is not collecting now (503).
    Off,
    /// A limit was reached (429): the server's Retry-After, if it gave one in seconds, and
    /// the reply in words for the operator.
    Limited(Option<u64>, String),
    /// No reply, or one about the server rather than the batches. In words for the operator.
    Failed(String),
}

pub struct HeardOutbox {
    file: PathBuf,
    /// The periods waiting, counted from the file once on opening and kept up to date by
    /// every change made here: the window asks for it every two seconds.
    waiting: u64,
    /// How many times everything waiting was deleted.
    clears: u64,
    /// Batches `trim` and `clear` dropped since last asked.
    dropped: Vec<String>,
}

/// The request body for a batch: the lines themselves, not a re-encoding of them.
pub fn body(batch: &[String]) -> String {
    format!("{{\"batches\":[{}]}}", batch.join(","))
}

/// Whether a line can go in a request: a damaged one (a write cut off part-way, a disk
/// error) would make the whole request invalid JSON.
fn whole(line: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(line).is_ok_and(|v| v.is_object())
}

fn slots_in<'a>(lines: impl IntoIterator<Item = &'a str>) -> u64 {
    lines.into_iter().map(|l| contents(l).0).sum()
}

/// The periods and messages in one line, and its oldest period.
fn contents(line: &str) -> (u64, u64, Option<f64>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return (0, 0, None) };
    let slots = v["slots"].as_array().cloned().unwrap_or_default();
    let decodes = slots.iter().map(|s| s["dec"].as_array().map_or(0, Vec::len) as u64).sum();
    let oldest = slots.iter().filter_map(|s| s["t"].as_f64()).reduce(f64::min);
    (slots.len() as u64, decodes, oldest)
}

impl HeardOutbox {
    /// Opens the file in `dir`. A last line cut off part-way is ended, so that the next
    /// batch added starts a line of its own; `trim` removes the damaged line.
    pub fn new(dir: &Path) -> Self {
        let mut out = Self { file: dir.join("heard.jsonl"), waiting: 0, clears: 0, dropped: Vec::new() };
        let text = out.text();
        if !text.is_empty() && !text.ends_with('\n') {
            let _ = std::fs::OpenOptions::new().append(true).open(&out.file).and_then(|mut f| f.write_all(b"\n"));
        }
        out.waiting = slots_in(text.lines());
        out
    }

    /// The batches dropped since last asked.
    pub fn take_dropped(&mut self) -> Vec<String> {
        std::mem::take(&mut self.dropped)
    }

    /// Half as many wait as can: the other half is for what comes in while they are sent.
    pub fn half_full(&self) -> bool {
        self.text().lines().count() >= MAX_BATCHES / 2
    }

    /// The oldest period waiting, Unix seconds.
    pub fn oldest(&self) -> Option<u64> {
        self.text().lines().filter_map(|l| contents(l).2).reduce(f64::min).map(|t| t as u64)
    }

    /// The file exactly as it is on disk.
    pub fn text(&self) -> String {
        std::fs::read_to_string(&self.file).unwrap_or_default()
    }

    /// How many periods are waiting.
    pub fn waiting_slots(&self) -> u64 {
        self.waiting
    }

    /// How many times `clear` deleted everything waiting: a batch taken for sending before
    /// a clear must not go.
    pub fn clears(&self) -> u64 {
        self.clears
    }

    pub fn add(&mut self, batches: &[HeardBatch]) -> io::Result<()> {
        if batches.is_empty() {
            return Ok(());
        }
        let mut text = String::new();
        for b in batches {
            text.push_str(&serde_json::to_string(b).expect("a batch is plain data"));
            text.push('\n');
        }
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::OpenOptions::new().create(true).append(true).open(&self.file)?.write_all(text.as_bytes())?;
        self.waiting += batches.iter().map(|b| b.slots.len() as u64).sum::<u64>();
        Ok(())
    }

    /// Drops damaged lines and batches holding a period older than `MAX_AGE_S` at `now`,
    /// then the oldest past `MAX_BATCHES`. Says how many went.
    pub fn trim(&mut self, now: u64) -> io::Result<u64> {
        let text = self.text();
        let lines: Vec<&str> = text.lines().collect();
        let fresh: Vec<&str> = lines.iter().filter(|l| whole(l) && contents(l).2.is_none_or(|t| (now as f64) - t <= MAX_AGE_S as f64)).copied().collect();
        let keep = &fresh[fresh.len().saturating_sub(MAX_BATCHES)..];
        let dropped = lines.len() - keep.len();
        if dropped > 0 {
            let gone: Vec<String> = lines.iter().filter(|l| !keep.contains(l)).map(|l| l.to_string()).collect();
            self.write(keep)?;
            self.dropped.extend(gone);
        }
        Ok(dropped as u64)
    }

    /// Takes what was sent (`msg`, `df`, `powerW`, `powerSrc`, decision 202) off every
    /// transmitting slot waiting, for "Send contact outcomes" turned off (decision 212). The
    /// lines changed are written again with their keys in another order; the rest stay as
    /// they are. If any changed, a batch taken for sending before must not go, as for `clear`.
    pub fn strip_sent(&mut self) -> io::Result<()> {
        let text = self.text();
        let mut changed = false;
        let lines: Vec<String> = text
            .lines()
            .map(|line| {
                let Ok(mut v) = serde_json::from_str::<serde_json::Value>(line) else { return line.to_string() };
                let mut stripped = false;
                for slot in v["slots"].as_array_mut().into_iter().flatten().filter_map(|s| s.as_object_mut()) {
                    for key in ["msg", "df", "powerW", "powerSrc"] {
                        stripped |= slot.get("tx") == Some(&serde_json::Value::Bool(true)) && slot.remove(key).is_some();
                    }
                }
                changed |= stripped;
                if stripped { v.to_string() } else { line.to_string() }
            })
            .collect();
        if changed {
            self.clears += 1;
            self.write(&lines.iter().map(String::as_str).collect::<Vec<_>>())?;
        }
        Ok(())
    }

    /// Deletes every unsent batch.
    pub fn clear(&mut self) -> io::Result<()> {
        self.clears += 1;
        let gone: Vec<String> = self.text().lines().map(str::to_string).collect();
        self.write(&[])?;
        self.dropped.extend(gone);
        Ok(())
    }

    fn write(&mut self, lines: &[&str]) -> io::Result<()> {
        if lines.is_empty() {
            match std::fs::remove_file(&self.file) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        } else {
            std::fs::write(&self.file, lines.iter().flat_map(|l| [*l, "\n"]).collect::<String>())?;
        }
        self.waiting = slots_in(lines.iter().copied());
        Ok(())
    }

    /// The next batches to send, oldest first: at most `PER_REQUEST`, and under `MAX_BODY`
    /// together unless the first is over it alone. `trim` first, to leave out damaged lines.
    pub fn batch(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut size = body(&[]).len();
        for line in self.text().lines().take(PER_REQUEST) {
            if !out.is_empty() && size + line.len() + 1 > MAX_BODY {
                break;
            }
            size += line.len() + 1;
            out.push(line.to_string());
        }
        out
    }

    /// Removes the lines of `batch` whose positions are not in `keep`. Lines added since
    /// stay, and if the file no longer starts with `batch` nothing is removed.
    fn settle(&mut self, batch: &[String], keep: &[usize]) -> io::Result<()> {
        let text = self.text();
        let lines: Vec<&str> = text.lines().collect();
        if lines.len() < batch.len() || !lines.iter().zip(batch).all(|(a, b)| a == b) {
            return Ok(());
        }
        let rest: Vec<&str> = lines.iter().enumerate().filter(|(i, _)| *i >= batch.len() || keep.contains(i)).map(|(_, l)| *l).collect();
        self.write(&rest)
    }

    /// What a reply means for the batches it answers. `Ok` once the server answered for
    /// them; `Err` says why some or all are still here.
    pub fn finish(&mut self, batch: &[String], result: Result<Reply, String>) -> Result<Settled, (Settled, Kept)> {
        let reply = match result {
            Ok(r) => r,
            Err(e) => return Err((Settled::default(), Kept::Failed(format!("the server could not be reached ({e})")))),
        };
        // By position, the batches not taken and why.
        let refused: Vec<(usize, String)> = serde_json::from_str::<serde_json::Value>(&reply.body)
            .ok()
            .and_then(|v| v["refused"].as_array().cloned())
            .unwrap_or_default()
            .iter()
            .filter_map(|r| Some((r["i"].as_u64()? as usize, r["why"].as_str().unwrap_or_default().to_string())))
            .filter(|(i, _)| *i < batch.len())
            .collect();
        let counted = |keep: &[usize], status: Option<u16>| {
            let mut s = Settled { status, ..Settled::default() };
            for (i, line) in batch.iter().enumerate().filter(|(i, _)| !keep.contains(i)) {
                if status.is_some() || refused.iter().any(|(r, _)| *r == i) {
                    s.refused += 1;
                } else {
                    let (slots, decodes, _) = contents(line);
                    s.taken += 1;
                    s.slots += slots;
                    s.decodes += decodes;
                }
            }
            s
        };
        let io = |e: io::Error| (Settled::default(), Kept::Failed(format!("the waiting decodes could not be updated ({e})")));
        match reply.status {
            200..=299 => {
                self.settle(batch, &[]).map_err(io)?;
                Ok(counted(&[], None))
            }
            // A limit holds back the batches it names; the rest were taken or refused.
            429 => {
                let keep: Vec<usize> = refused.iter().filter(|(_, why)| why.starts_with("limit:")).map(|(i, _)| *i).collect();
                let keep = if refused.is_empty() { (0..batch.len()).collect() } else { keep };
                self.settle(batch, &keep).map_err(io)?;
                Err((counted(&keep, None), Kept::Limited(reply.wait_s(), reply.refusal())))
            }
            // Refused as a whole for what it holds: sending it again would change nothing.
            400 | 413 | 422 => {
                self.settle(batch, &[]).map_err(io)?;
                Ok(counted(&[], Some(reply.status)))
            }
            503 => Err((Settled::default(), Kept::Off)),
            _ => Err((Settled::default(), Kept::Failed(reply.refusal()))),
        }
    }
}
