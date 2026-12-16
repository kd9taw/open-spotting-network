//! Past calls from a stored decode history (decisions 206 and 212): a day's history slots,
//! in time order, through the live call rules, [`osn_wsjtx::Session`], unchanged. This crate
//! judges nothing; it only turns stored slots into the lines `Session` already takes.
//!
//! Built for `wasm32-unknown-unknown` it is the module the server loads
//! (`tools/build-replay-wasm.sh`), so the server and the Companion run the same rules.
//!
//! - A transmitting slot with its text (`msg`, decision 202) is a `Tx` line at the slot's
//!   start; one without it is skipped. Each decode of a listening slot is an `Rx` line.
//! - A day is worked out from itself, [`WARM_S`] before it and [`SETTLE_S`] after it; a
//!   call belongs to the day its first transmission is in.
//! - Known differences from live: a transmission is timed at its slot's start, not the
//!   second it was keyed; no log is read, so `logged` is always false; `p` and `shown` are
//!   absent.

use osn_outcome::{CallRecord, Record, LOG_GRACE_S, RECOUNT_S, SUCCESS_S};
use osn_wsjtx::{AllTxtLine, Session};
use serde::{Deserialize, Serialize};

/// Read before a day: the longest any rule looks back.
pub const WARM_S: u64 = RECOUNT_S;
/// Read after a day: when the last call that began in it has settled.
pub const SETTLE_S: u64 = SUCCESS_S + LOG_GRACE_S;
/// The `app` of the records the server makes.
pub const APP: &str = concat!("osn-server/history+osn-replay/", env!("CARGO_PKG_VERSION"));

/// One slot of a stored history part, as the rules need it.
#[derive(Clone, Debug, PartialEq)]
pub struct Slot {
    /// The slot's start in half seconds since 1970.
    pub t_half: u64,
    pub call: String,
    pub me: String,
    pub dial: u64,
    pub mode: String,
    /// A transmitting slot, and what was sent if the part says.
    pub tx: Option<Option<String>>,
    /// Signal report and message of each decode.
    pub dec: Vec<(i32, String)>,
}

#[derive(Deserialize)]
struct Batch {
    call: String,
    me: String,
    dial: u64,
    mode: String,
    slots: Vec<PartSlot>,
}

#[derive(Deserialize)]
struct PartSlot {
    t: f64,
    #[serde(default)]
    tx: bool,
    msg: Option<String>,
    dec: Option<Vec<Decode>>,
}

#[derive(Deserialize)]
struct Decode {
    snr: i32,
    msg: String,
}

/// The slots of stored history: `heard` batches, one JSON object a line, as the history
/// route stores them. In time order; slots at the same moment keep the order given.
pub fn read_parts(text: &str) -> Result<Vec<Slot>, String> {
    let mut out = Vec::new();
    for (i, line) in text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let b: Batch = serde_json::from_str(line).map_err(|e| format!("line {}: {e}", i + 1))?;
        for s in b.slots {
            if !(s.t.is_finite() && s.t >= 0.0 && (s.t * 2.0).fract() == 0.0) {
                return Err(format!("line {}: slot time {}", i + 1, s.t));
            }
            out.push(Slot {
                t_half: (s.t * 2.0) as u64,
                call: b.call.clone(),
                me: b.me.clone(),
                dial: b.dial,
                mode: b.mode.clone(),
                tx: s.tx.then_some(s.msg),
                dec: s.dec.unwrap_or_default().into_iter().map(|d| (d.snr, d.msg)).collect(),
            });
        }
    }
    out.sort_by_key(|s| s.t_half);
    Ok(out)
}

/// The adapter: `slots`, in time order, through `Session`; the calls settled by `end`.
pub fn replay<'a>(slots: impl IntoIterator<Item = &'a Slot>, app: &str, end: u64) -> Vec<CallRecord> {
    let mut s = Session::new(app);
    let mut out = Vec::new();
    for slot in slots {
        let t = slot.t_half / 2;
        s.set_my_station(&slot.call, &slot.me);
        out.extend(s.tick(t));
        match &slot.tx {
            Some(Some(msg)) => s.feed_line(&AllTxtLine::Tx { t, dial_hz: slot.dial, mode: slot.mode.clone(), df: None, message: msg.clone() }),
            Some(None) => {}
            None => {
                for (snr, msg) in &slot.dec {
                    s.feed_line(&AllTxtLine::Rx { slot_start: t, dial_hz: slot.dial, mode: slot.mode.clone(), snr: *snr, dt: 0.0, df: 0, message: msg.clone() });
                }
            }
        }
    }
    out.extend(s.tick(end));
    let mut calls: Vec<CallRecord> = out.into_iter().filter_map(|r| if let Record::Call(c) = r { Some(c) } else { None }).collect();
    calls.sort_by(|a, b| (a.t, &a.band, &a.mode, &a.dx).cmp(&(b.t, &b.band, &b.mode, &b.dx)));
    calls
}

/// The calls that began in `from..to`, from the slots of `from - WARM_S..to + SETTLE_S`.
pub fn day_calls(slots: &[Slot], app: &str, from: u64, to: u64) -> Vec<CallRecord> {
    let window = from.saturating_sub(WARM_S)..to + SETTLE_S;
    let mut calls = replay(slots.iter().filter(|s| window.contains(&(s.t_half / 2))), app, to + SETTLE_S);
    calls.retain(|c| (from..to).contains(&c.t));
    calls
}

/// [`day_calls`] on stored history text, as JSON: `{"calls":[...]}`, or `{"error":"..."}`
/// when the text cannot be read.
pub fn day_json(text: &str, from: u64, to: u64) -> String {
    match read_parts(text) {
        Ok(slots) => Out::Calls(day_calls(&slots, APP, from, to)),
        Err(e) => Out::Error(e),
    }
    .json()
}

/// What `day_json` gives, its fields in the order the types declare them.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Out {
    Calls(Vec<CallRecord>),
    Error(String),
}

impl Out {
    fn json(&self) -> String {
        serde_json::to_string(self).expect("plain data")
    }
}

/// The two exports of the .wasm. The caller writes the history text into the buffer `alloc`
/// gives, then calls `replay` with the day's bounds in Unix seconds; it returns a pointer to
/// a little-endian u32 length followed by that many bytes of [`day_json`]'s output, valid
/// until the next call.
#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::sync::Mutex;

    static INPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());
    static OUTPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

    #[no_mangle]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        let mut input = INPUT.lock().unwrap();
        *input = vec![0; len];
        input.as_mut_ptr()
    }

    #[no_mangle]
    pub extern "C" fn replay(from: f64, to: f64) -> *const u8 {
        let whole = |x: f64| x.is_finite() && x >= 0.0 && x.fract() == 0.0;
        let json = match (std::str::from_utf8(&INPUT.lock().unwrap()), whole(from) && whole(to) && from <= to) {
            (Ok(text), true) => super::day_json(text, from as u64, to as u64),
            (Err(e), _) => super::Out::Error(format!("not UTF-8: {e}")).json(),
            (_, false) => super::Out::Error(format!("day bounds {from}..{to}")).json(),
        };
        let mut output = OUTPUT.lock().unwrap();
        output.clear();
        output.extend_from_slice(&(json.len() as u32).to_le_bytes());
        output.extend_from_slice(json.as_bytes());
        output.as_ptr()
    }
}
