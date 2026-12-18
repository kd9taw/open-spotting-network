//! The score request and what is done with the reply.

use osn_outcome::{base_call, is_amateur_call, Score};
use osn_wsjtx::Session;
use serde::{Deserialize, Serialize};

use crate::settings::Settings;

/// The most targets the server takes in one score request (decision 219).
pub const MAX_TARGETS: usize = 250;
const FIRST_WAIT_S: u64 = 60;
const LONGEST_WAIT_S: u64 = 600;

#[derive(Serialize)]
struct Request<'a> {
    v: u8,
    call: &'a str,
    grid: &'a str,
    band: &'a str,
    mode: &'a str,
    targets: &'a [Target],
    /// Whether the server may keep its own copy of the reply: only while the operator
    /// sends outcomes, which is what the copy is checked against.
    keep: bool,
}

/// One station asked about: with the signal report of a decode behind it, or plain.
#[derive(Serialize)]
#[serde(untagged)]
enum Target {
    Plain(String),
    Heard { call: String, snr: i32 },
}

/// The server's range for `snr`, the same as in a record.
const SNR_RANGE: std::ops::RangeInclusive<i32> = -40..=60;

/// The body of a score request, or `None` when none is to be made: scores are off and
/// outcomes are not being sent, WSJT-X has not yet said who and where the station is, or
/// nothing has been decoded. A program that sends outcomes asks whether or not scores are
/// shown, since a record is usable only against the server's copy of a reply (decision 58).
/// `station` is what `Session::station` gives: callsign, locator, band, mode. Each target
/// is a callsign with the dB of its latest decode on this band and mode, at most 300 seconds
/// old, or none; a dB outside the server's range is left off and the callsign sent plain.
pub fn request_body(settings: &Settings, station: Option<(String, String, &'static str, String)>, mut targets: Vec<(String, Option<i32>)>) -> Option<String> {
    if !settings.shows_scores() && !settings.sends_outcomes() {
        return None;
    }
    let (call, grid, band, mode) = station?;
    // Only ever the four-character locator, whatever finer one the operator has declared.
    let grid: String = grid.chars().take(4).collect();
    // The server refuses the whole request if any target is not shaped like a callsign.
    targets.retain(|(t, _)| is_callsign(t));
    // The server refuses an own callsign not shaped as an amateur one (decision 121).
    if !is_amateur_call(&call) || grid.chars().count() != 4 || targets.is_empty() {
        return None;
    }
    targets.truncate(MAX_TARGETS);
    let targets: Vec<Target> = targets
        .into_iter()
        .map(|(call, snr)| match snr.filter(|s| SNR_RANGE.contains(s)) {
            Some(snr) => Target::Heard { call, snr },
            None => Target::Plain(call),
        })
        .collect();
    Some(serde_json::to_string(&Request { v: 1, call: &call, grid: &grid, band, mode: &mode, targets: &targets, keep: settings.sends_outcomes() }).expect("a request is plain data"))
}

/// The server's rule for a target: capitals, digits and `/`, 3 to 11 characters, with at
/// least one letter and one digit.
fn is_callsign(s: &str) -> bool {
    (3..=11).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'/')
        && s.bytes().any(|b| b.is_ascii_uppercase())
        && s.bytes().any(|b| b.is_ascii_digit())
}

#[derive(Deserialize)]
struct Reply {
    #[serde(default)]
    scores: Vec<Entry>,
    #[serde(default)]
    attribution: String,
    /// How many seconds the scores stay good. A reply that does not say is good for none.
    #[serde(default)]
    ttl: u64,
}

#[derive(Deserialize)]
struct Entry {
    call: String,
    p: Option<f32>,
    /// The server decides which scores an operator sees. One it does not say to show is
    /// not shown.
    #[serde(default)]
    show: bool,
}

#[derive(Debug, PartialEq)]
pub struct Applied {
    /// Every score in the reply, shown or not, by base callsign.
    pub all: Vec<(String, f32)>,
    /// The scores the operator may see. A hidden station is simply absent, as one with no
    /// score is.
    pub visible: Vec<(String, f32)>,
    pub attribution: String,
    /// How many seconds after the reply its scores may be shown and recorded.
    pub ttl: u64,
}

/// Gives every score in a reply to the session, marked shown or not, so that a call to a
/// hidden station still records the score it had. With `show_scores` off nothing is shown.
pub fn apply_reply(body: &str, session: &mut Session, show_scores: bool) -> Result<Applied, String> {
    let reply: Reply = serde_json::from_str(body).map_err(|e| format!("the reply was not a score reply ({e})"))?;
    let mut applied = Applied { all: Vec::new(), visible: Vec::new(), attribution: reply.attribution, ttl: reply.ttl };
    for entry in reply.scores {
        let Some(p) = entry.p.filter(|p| (0.0..=1.0).contains(p)) else { continue };
        let call = base_call(&entry.call);
        let shown = entry.show && show_scores;
        session.set_score(&call, Score { p, shown });
        if shown {
            applied.visible.push((call.clone(), p));
        }
        applied.all.push((call, p));
    }
    Ok(applied)
}

/// How long to wait before the next score request: a minute, doubling after each failure
/// up to ten minutes.
#[derive(Debug)]
pub struct Backoff(u64);

impl Default for Backoff {
    fn default() -> Self {
        Backoff(FIRST_WAIT_S)
    }
}

impl Backoff {
    pub fn delay(&self) -> u64 {
        self.0
    }
    pub fn ok(&mut self) {
        self.0 = FIRST_WAIT_S;
    }
    pub fn failed(&mut self) {
        self.0 = (self.0 * 2).min(LONGEST_WAIT_S);
    }
}
