//! Outcome records waiting to be sent: one JSON line each in `outbox.jsonl`. The file is
//! what the operator is shown and what is posted, byte for byte.

use std::io::{self, Write};
use std::path::{Path, PathBuf};

use osn_outcome::Record;

use crate::http::{Http, Reply};

/// Records in one request.
pub const BATCH: usize = 50;
/// Sending stops once this many records the gate counts, each with a score, have been sent.
pub const CAP: u32 = 100;

/// What became of a batch the server answered for.
#[derive(Debug, PartialEq)]
pub enum Sent {
    /// There was nothing to send.
    Nothing,
    Accepted(usize),
    /// Refused as invalid, with the HTTP status. The records were removed.
    Refused(usize, u16),
}

pub struct Outbox {
    file: PathBuf,
    /// How many counted records the server has taken, as a number in a file.
    sent_file: PathBuf,
}

/// The request body for a batch: the lines themselves, not a re-encoding of them.
pub fn body(batch: &[String]) -> String {
    format!("{{\"records\":[{}]}}", batch.join(","))
}

/// Whether a line counts towards the cap: a record the gate counts, by the same rule as
/// `Record::counts`, that carried a score (decision 59). While no scores are given nothing
/// counts, so sending never stops.
fn line_counts(line: &str) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return false };
    !v["p"].is_null() && (v["kind"] == "qsy" || (v["kind"] == "call" && v["init"] != "cq"))
}

impl Outbox {
    pub fn new(dir: &Path) -> Self {
        Self { file: dir.join("outbox.jsonl"), sent_file: dir.join("sent-counted") }
    }

    /// The outbox exactly as it is on disk.
    pub fn text(&self) -> String {
        std::fs::read_to_string(&self.file).unwrap_or_default()
    }

    pub fn sent_counted(&self) -> u32 {
        std::fs::read_to_string(&self.sent_file).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0)
    }

    pub fn full(&self) -> bool {
        self.sent_counted() >= CAP
    }

    /// Keeps the records for sending, if the operator has sending on and the cap is not
    /// reached. Otherwise they are dropped: nothing is stored for later.
    pub fn add(&self, records: &[Record], send_outcomes: bool) -> io::Result<()> {
        if !send_outcomes || records.is_empty() || self.full() {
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

    /// The server has answered for `batch`, taking it (`accepted`) or refusing it as
    /// invalid. Either way those lines are done with. Lines added since stay, and if the
    /// outbox was emptied meanwhile nothing that came after is mistaken for the batch.
    pub fn settle(&self, batch: &[String], accepted: bool) -> io::Result<()> {
        self.settle_but(batch, accepted, &[])
    }

    /// As `settle`, where the server took the batch but refused the records at `refused`.
    /// Those are removed like the rest, and do not count towards the allowance.
    fn settle_but(&self, batch: &[String], accepted: bool, refused: &[usize]) -> io::Result<()> {
        if accepted {
            let counted = batch.iter().enumerate().filter(|(i, l)| !refused.contains(i) && line_counts(l)).count() as u32;
            if counted > 0 {
                std::fs::write(&self.sent_file, (self.sent_counted() + counted).to_string())?;
            }
        }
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
        self.finish(&batch, result)
    }

    /// What a reply means for the batch it answers.
    pub fn finish(&self, batch: &[String], result: Result<Reply, String>) -> Result<Sent, String> {
        match result {
            Ok(r) if r.ok() => {
                // The reply lists, by position, any records it would not take.
                let refused: Vec<usize> = serde_json::from_str::<serde_json::Value>(&r.body)
                    .ok()
                    .and_then(|v| v["refused"].as_array().map(|a| a.iter().filter_map(|x| x["i"].as_u64()).map(|i| i as usize).collect()))
                    .unwrap_or_default();
                self.settle_but(batch, true, &refused).map(|_| Sent::Accepted(batch.len() - refused.len().min(batch.len()))).map_err(|e| e.to_string())
            }
            // Refused for what the records are, so sending them again would change nothing.
            // Any other refusal (no such service, not allowed, asked to wait) is about the
            // server, and the records are kept.
            Ok(r) if matches!(r.status, 400 | 413 | 422) => {
                self.settle(batch, false).map(|_| Sent::Refused(batch.len(), r.status)).map_err(|e| e.to_string())
            }
            Ok(r) => Err(r.refusal()),
            Err(e) => Err(format!("the server could not be reached ({e})")),
        }
    }
}
