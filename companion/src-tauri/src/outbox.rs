//! Outcome records waiting to be sent: one JSON line each in `outbox.jsonl`. The file is
//! what is posted, byte for byte, and what the operator is shown, but for a score the
//! operator was not shown, which is masked on screen (decision 123).

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use osn_outcome::Record;

use crate::http::{Http, Reply};

/// Records in one request.
pub const BATCH: usize = 50;
/// The most records kept waiting; past it the oldest are dropped.
pub const MAX_RECORDS: usize = 500;
/// A record whose first transmission is older than this is dropped: the server refuses
/// anything over seven days.
pub const MAX_AGE_S: u64 = 6 * 86_400;

/// What became of a batch the server answered for.
#[derive(Debug, PartialEq)]
pub enum Sent {
    /// There was nothing to send.
    Nothing,
    Accepted(usize),
    /// Refused as invalid, with the HTTP status. The records were removed.
    Refused(usize, u16),
}

/// There is no limit on how many records are sent (the owner, 2026-12-06): the analysis
/// counts at most 100 of one operator's, and the rest still help the score learn. What waits
/// is bounded by `MAX_RECORDS` and `MAX_AGE_S`.
pub struct Outbox {
    file: PathBuf,
}

/// Stands in on screen for a score the operator was not shown.
pub const MASK: &str = "•••";

/// The outbox as the operator is shown it: every line as it is, except that `p` is masked
/// wherever `shown` is false (decision 123), so a withheld score is not seen here either.
/// Only the display changes; what is posted is the file.
pub fn on_screen(text: &str) -> String {
    text.split_inclusive('\n').map(mask_line).collect()
}

fn mask_line(line: &str) -> String {
    let withheld = serde_json::from_str::<serde_json::Value>(line).is_ok_and(|v| v["shown"] == false && v["p"].is_number());
    // `"p":` occurs once in a record: no other key is `p`, and a quote inside a string value
    // is escaped.
    match line.find("\"p\":").filter(|_| withheld) {
        Some(at) => {
            let start = at + "\"p\":".len();
            let len = line[start..].find(|c: char| !(c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E'))).unwrap_or(line.len() - start);
            format!("{}{MASK}{}", &line[..start], &line[start + len..])
        }
        None => line.to_string(),
    }
}

/// The request body for a batch: the lines themselves, not a re-encoding of them.
pub fn body(batch: &[String]) -> String {
    format!("{{\"records\":[{}]}}", batch.join(","))
}

impl Outbox {
    pub fn new(dir: &Path) -> Self {
        Self { file: dir.join("outbox.jsonl") }
    }

    /// The outbox exactly as it is on disk.
    pub fn text(&self) -> String {
        std::fs::read_to_string(&self.file).unwrap_or_default()
    }

    /// Keeps the records for sending, if the operator has sending on. Otherwise they are
    /// dropped: nothing is stored for later.
    pub fn add(&self, records: &[Record], send_outcomes: bool) -> io::Result<()> {
        if !send_outcomes || records.is_empty() {
            return Ok(());
        }
        let mut text = String::new();
        for r in records {
            text.push_str(&serde_json::to_string(r).expect("a record is plain data"));
            text.push('\n');
        }
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::OpenOptions::new().create(true).append(true).open(&self.file)?.write_all(text.as_bytes())
    }

    /// Drops records more than six days old at `now`, then the oldest past 500. Says how many
    /// went. Every other line stays as it is.
    pub fn trim(&self, now: u64) -> io::Result<usize> {
        let text = self.text();
        let lines: Vec<&str> = text.lines().collect();
        let too_old = |line: &&str| serde_json::from_str::<serde_json::Value>(line).ok().and_then(|v| v["t"].as_u64()).is_some_and(|t| now.saturating_sub(t) > MAX_AGE_S);
        let fresh: Vec<&str> = lines.iter().filter(|l| !too_old(l)).copied().collect();
        let keep = &fresh[fresh.len().saturating_sub(MAX_RECORDS)..];
        let dropped = lines.len() - keep.len();
        if dropped == 0 {
            return Ok(0);
        }
        if keep.is_empty() {
            self.clear()?;
        } else {
            std::fs::write(&self.file, keep.iter().flat_map(|l| [*l, "\n"]).collect::<String>())?;
        }
        Ok(dropped)
    }

    /// Deletes every unsent record.
    pub fn clear(&self) -> io::Result<()> {
        match std::fs::remove_file(&self.file) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// The next lines to send, oldest first.
    pub fn batch(&self) -> Vec<String> {
        self.text().lines().take(BATCH).map(str::to_string).collect()
    }

    /// The server has answered for `batch`, taking it or refusing it as invalid. Either way
    /// those lines are done with. Lines added since stay, and if the outbox was emptied
    /// meanwhile nothing that came after is mistaken for the batch.
    pub fn settle(&self, batch: &[String]) -> io::Result<()> {
        let text = self.text();
        let lines: Vec<&str> = text.lines().collect();
        if !lines.iter().zip(batch).all(|(a, b)| a == b) || lines.len() < batch.len() {
            return Ok(());
        }
        let rest: String = lines[batch.len()..].iter().flat_map(|l| [l, "\n"]).collect();
        if rest.is_empty() {
            self.clear()
        } else {
            std::fs::write(&self.file, rest)
        }
    }

    /// Sends one batch. `Err` says why the records are still here.
    pub fn upload(&self, http: &dyn Http, server: &str) -> Result<Sent, String> {
        let batch = self.batch();
        if batch.is_empty() {
            return Ok(Sent::Nothing);
        }
        let result = http.post_json(&crate::core::url(server, "/v0/outcome"), &body(&batch));
        self.finish(&batch, result.map_err(|e| e.why))
    }

    /// What a reply means for the batch it answers.
    pub fn finish(&self, batch: &[String], result: Result<Reply, String>) -> Result<Sent, String> {
        match result {
            Ok(r) if r.ok() => {
                // The reply lists, by position, any records it would not take. They are removed
                // like the rest: sending them again would change nothing.
                let refused = serde_json::from_str::<serde_json::Value>(&r.body).ok().and_then(|v| v["refused"].as_array().map(Vec::len)).unwrap_or(0);
                self.settle(batch).map(|_| Sent::Accepted(batch.len() - refused.min(batch.len()))).map_err(|e| e.to_string())
            }
            // Refused for what the records are, so sending them again would change nothing.
            // Any other refusal (no such service, not allowed, asked to wait) is about the
            // server, and the records are kept.
            Ok(r) if matches!(r.status, 400 | 413 | 422) => {
                self.settle(batch).map(|_| Sent::Refused(batch.len(), r.status)).map_err(|e| e.to_string())
            }
            Ok(r) => Err(r.refusal()),
            Err(e) => Err(format!("the server could not be reached ({e})")),
        }
    }
}
