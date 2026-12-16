//! The `heard` record: every FT8 and FT4 message a station's radio decoded, sent in one
//! batch per band, dial and mode once a minute (decisions 160 and 167).
//! Like the rest of this crate it touches no radio, network, file or clock: a client reports
//! what was decoded, transmitted or seen decoding, and collects batches from [`HeardBuilder::tick`].
//!
//! A slot is sent only once it has closed, and only once. An empty slot is claimed only with
//! evidence: the program seen decoding it over UDP (`"dec":[]`), or, with no UDP evidence,
//! inside a gap of at most [`INFER_GAP_S`] between two decoded slots on the same dial
//! (`"dec":[],"inf":true`). Anything else is absent, which means unknown. A slot a UDP Decode
//! showed holding a decode is never sent empty: it waits for its decodes, and is dropped and
//! counted if they have not come [`HOLD_S`] after it started.

use std::collections::{BTreeMap, HashMap};

use serde::{Serialize, Serializer};

use crate::base_call;

/// Batches are given at most this often.
pub const SEND_EVERY_S: u64 = 60;
/// From files alone, empty slots are inferred only between two decoded slots at most this
/// far apart (owner, 2026-12-12).
pub const INFER_GAP_S: u64 = 120;
/// How long a slot is remembered after it is sent, to keep later evidence from sending it
/// twice. Longer than `INFER_GAP_S`.
const KEEP_S: u64 = 600;
/// How long after it starts a slot known to hold a decode waits for its decodes. Shorter
/// than `KEEP_S`, so a decode read after that is not sent alone.
const HOLD_S: u64 = 300;
/// The server's limits (`src/heard.ts`): it refuses a whole batch past any of them.
pub const MAX_SLOTS: usize = 40;
pub const MAX_DECODES: usize = 150;
/// The server refuses a batch holding a slot older than this, or further ahead than
/// `AHEAD_S` (`src/heard.ts`, OLDEST_S and AHEAD_S).
pub const OLDEST_S: u64 = 7 * 86400;
pub const AHEAD_S: u64 = 600;

/// One decode, as the decoding program printed it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HeardDecode {
    /// Audio frequency, Hz.
    pub df: u32,
    pub snr: i32,
    /// Time offset, seconds. Sent to a tenth, as the programs print it.
    #[serde(serialize_with = "tenths")]
    pub dt: f32,
    /// The message as decoded, without the decoder's marks below.
    pub msg: String,
    /// Decoded with a-priori information (WSJT-X's `a1` to `a7`).
    #[serde(skip_serializing_if = "is_false")]
    pub ap: bool,
    /// Marked low confidence by the decoder (WSJT-X's `?`).
    #[serde(skip_serializing_if = "is_false")]
    pub lowq: bool,
}

fn tenths<S: Serializer>(dt: &f32, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_f64(tenth(*dt))
}

fn tenth(dt: f32) -> f64 {
    (f64::from(dt) * 10.0).round() / 10.0
}

impl HeardDecode {
    /// Inside every range the server checks.
    fn fits(&self) -> bool {
        self.df <= 6000
            && (-40..=60).contains(&self.snr)
            && (-5.0..=5.0).contains(&tenth(self.dt))
            && (1..=40).contains(&self.msg.len())
            && self.msg.bytes().all(|b| (0x20..=0x7e).contains(&b))
    }
}

/// A slot start in half seconds, as Unix seconds: whole, or a half for FT4's :07.5.
fn half_seconds<S: Serializer>(h: &u64, s: S) -> Result<S::Ok, S::Error> {
    if h.is_multiple_of(2) { s.serialize_u64(h / 2) } else { s.serialize_f64(*h as f64 / 2.0) }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HeardSlot {
    /// The slot's true start in half seconds since 1970, sent as Unix seconds: an FT4 slot
    /// WSJT-X stamps :07 is sent as :07.5, as the server's check wants.
    #[serde(rename = "t", serialize_with = "half_seconds")]
    pub t_half: u64,
    /// This station was transmitting in the slot.
    #[serde(skip_serializing_if = "is_false")]
    pub tx: bool,
    /// What was decoded. Empty: listening, and nothing heard. Absent on a transmitting slot:
    /// the server takes nothing more from one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dec: Option<Vec<HeardDecode>>,
    /// An empty slot inferred from files alone, not seen.
    #[serde(skip_serializing_if = "is_false")]
    pub inf: bool,
    /// On a transmitting slot, what was sent, where known and turned on (decision 202).
    #[serde(flatten)]
    pub sent: TxSent,
}

/// Where a transmitting slot's power came from (decision 202, rev 54).
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PowerSrc {
    /// The set power read from the radio over CAT: not measured output, not after an amplifier.
    Radio,
    /// The figure the operator entered.
    Typed,
}

/// What this station sent in a transmitting slot (decision 202, rev 54): the message, its
/// audio offset in Hz, and the power in watts with where it came from. Each is left out when
/// not known. The client cuts a locator of 6 characters or more in the message to 4 first
/// (decision 210, `osn_wsjtx::cut_locators`).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct TxSent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub msg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub df: Option<u32>,
    #[serde(flatten, serialize_with = "power", skip_serializing_if = "Option::is_none")]
    pub power: Option<(f64, PowerSrc)>,
}

fn power<S: Serializer>(p: &Option<(f64, PowerSrc)>, s: S) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeMap;
    let mut m = s.serialize_map(None)?;
    if let Some((w, src)) = p {
        m.serialize_entry("powerW", w)?;
        m.serialize_entry("powerSrc", src)?;
    }
    m.end()
}

impl TxSent {
    /// Each value inside the range the server checks, the rest left out (`src/heard.ts`).
    fn fitted(self) -> TxSent {
        TxSent {
            msg: self.msg.filter(|m| (1..=40).contains(&m.len()) && m.bytes().all(|b| (0x20..=0x7e).contains(&b))),
            df: self.df.filter(|df| *df <= 6000),
            power: self.power.filter(|(w, _)| (0.01..=2000.0).contains(w)),
        }
    }

    fn is_empty(&self) -> bool {
        self.msg.is_none() && self.df.is_none() && self.power.is_none()
    }
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HeardBatch {
    pub v: u8,
    pub kind: &'static str,
    /// My callsign, without prefix or suffix.
    pub call: String,
    /// My locator, four characters.
    pub me: String,
    pub app: String,
    /// The decoding program: `WSJT-X`, `JTDX` or `Nexus`.
    pub src: String,
    pub band: String,
    /// Dial frequency, Hz.
    pub dial: u64,
    pub mode: String,
    pub slots: Vec<HeardSlot>,
}

/// A batch of the history upload (decisions 165 and 167 e): the live record's batch, marked
/// `hist`, and `settings` when its callsign and locator are today's settings rather than what
/// that day's own transmissions showed. `left` (decision 212, rev 57): the decodes of its UTC
/// day left out because their band was not certain, the same on every batch of the day, and
/// left out when none.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HistoryBatch {
    #[serde(flatten)]
    pub batch: HeardBatch,
    /// Always true.
    pub hist: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub settings: bool,
    #[serde(skip_serializing_if = "is_zero")]
    pub left: u64,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// Band, mode, dial.
type Key = (String, String, u64);

#[derive(Default)]
struct Slot {
    dec: Vec<HeardDecode>,
    tx: bool,
    /// What the first transmission in the slot that said anything sent.
    said: Option<TxSent>,
    /// Seen decoding over UDP.
    seen: bool,
    /// A UDP Decode showed it holds a decode: it is not sent until one arrives.
    holds_decode: bool,
    inferred: bool,
    sent: bool,
}

impl Slot {
    fn empty(&self) -> bool {
        self.dec.is_empty() && !self.tx && !self.seen && !self.inferred
    }

    /// Known to hold a decode that has not arrived.
    fn waiting(&self) -> bool {
        self.holds_decode && self.dec.is_empty() && !self.tx
    }
}

pub struct HeardBuilder {
    call: String,
    me: String,
    app: String,
    src: String,
    /// What was sent is kept and given on transmitting slots (`set_tx_text`).
    tx_text: bool,
    /// By key, then by slot start in half seconds.
    slots: HashMap<Key, BTreeMap<u64, Slot>>,
    /// The latest decoded slot on each key, in half seconds.
    last_decoded: HashMap<Key, u64>,
    next_send: u64,
    out_of_window: u64,
    unfit: u64,
    missing_decodes: u64,
}

/// A slot's length in half seconds, for the two modes sent.
fn period_halves(mode: &str) -> Option<u64> {
    match mode {
        "FT8" => Some(30),
        "FT4" => Some(15),
        _ => None,
    }
}

impl HeardBuilder {
    /// `app` names the client and its version; `src` the decoding program, `WSJT-X`, `JTDX` or `Nexus`.
    pub fn new(my_call: &str, my_locator: &str, app: &str, src: &str) -> Self {
        Self {
            call: base_call(my_call),
            me: my_locator.chars().take(4).collect::<String>().to_ascii_uppercase(),
            app: app.to_string(),
            src: src.to_string(),
            tx_text: false,
            slots: HashMap::new(),
            last_decoded: HashMap::new(),
            next_send: 0,
            out_of_window: 0,
            unfit: 0,
            missing_decodes: 0,
        }
    }

    /// The slot that starts at `t`, as the program stamps it, in half seconds; `None` for a
    /// mode not sent, or a time off the mode's grid.
    fn slot(&self, t: u64, band: &str, dial: u64, mode: &str) -> Option<(Key, u64)> {
        let period = period_halves(mode).filter(|_| !band.is_empty())?;
        // A stamp is the start to the second below: FT4's :07.5 is written :07.
        let h = [2 * t, 2 * t + 1].into_iter().find(|h| h % period == 0)?;
        Some(((band.to_string(), mode.to_string(), dial), h))
    }

    fn entry(&mut self, key: &Key, h: u64) -> &mut Slot {
        self.slots.entry(key.clone()).or_default().entry(h).or_default()
    }

    /// My radio decoded `d` in the slot that starts at `t`.
    pub fn decoded(&mut self, t: u64, band: &str, dial: u64, mode: &str, d: HeardDecode) {
        let Some((key, h)) = self.slot(t, band, dial, mode) else { return };
        if !d.fits() {
            self.unfit += 1;
            // Dropped, it still shows the slot was decoded: never inferred or sent empty.
            self.decode_seen(t, band, dial, mode);
            return;
        }
        let first = self.entry(&key, h).dec.is_empty();
        let slot = self.entry(&key, h);
        if slot.dec.len() < MAX_DECODES {
            slot.dec.push(d);
        }
        slot.inferred = false;
        if first {
            if let Some(&a) = self.last_decoded.get(&key).filter(|&&a| a < h) {
                self.infer(&key, a, h);
            }
            let last = self.last_decoded.entry(key).or_insert(h);
            *last = (*last).max(h);
        }
    }

    /// Fills the empty slots between decoded slots `a` and `b` (half seconds) as inferred,
    /// when the gap is short and nothing from UDP said which slots were decoded.
    fn infer(&mut self, key: &Key, a: u64, b: u64) {
        if b - a > 2 * INFER_GAP_S {
            return;
        }
        let period = period_halves(&key.1).expect("only sent modes are kept");
        let slots = self.slots.entry(key.clone()).or_default();
        if slots.range(a..=b).any(|(_, s)| s.seen) {
            return;
        }
        for h in (a + period..b).step_by(period as usize) {
            let s = slots.entry(h).or_default();
            if s.empty() && !s.sent {
                s.inferred = true;
            }
        }
    }

    /// Whether what this station sent is kept and given on its transmitting slots (decision
    /// 202); off until turned on. The Companion has it on only while "Send contact outcomes"
    /// is (decision 212). Turned off, what is held and not yet given is dropped.
    pub fn set_tx_text(&mut self, on: bool) {
        self.tx_text = on;
        if !on {
            self.slots.values_mut().flat_map(BTreeMap::values_mut).for_each(|s| s.said = None);
        }
    }

    /// My callsign, as the batches carry it.
    pub fn call(&self) -> &str {
        &self.call
    }

    /// I was transmitting in the slot that starts at `t`.
    pub fn transmitted(&mut self, t: u64, band: &str, dial: u64, mode: &str) {
        self.transmitted_with(t, band, dial, mode, TxSent::default());
    }

    /// I was transmitting `sent` in the slot that starts at `t`. Kept only while turned on
    /// (`set_tx_text`), and only the first that says anything in a slot: the message the
    /// live rules take (a message changed mid-slot writes a second line).
    pub fn transmitted_with(&mut self, t: u64, band: &str, dial: u64, mode: &str, sent: TxSent) {
        let Some((key, h)) = self.slot(t, band, dial, mode) else { return };
        let keep = self.tx_text;
        let slot = self.entry(&key, h);
        slot.tx = true;
        slot.inferred = false;
        let sent = sent.fitted();
        if keep && slot.said.is_none() && !sent.is_empty() {
            slot.said = Some(sent);
        }
    }

    /// UDP showed the program decoding the slot that starts at `t`.
    pub fn listened(&mut self, t: u64, band: &str, dial: u64, mode: &str) {
        let Some((key, h)) = self.slot(t, band, dial, mode) else { return };
        let slot = self.entry(&key, h);
        slot.seen = true;
        slot.inferred = false;
    }

    /// A UDP Decode showed the program decoded something in the slot that starts at `t`.
    pub fn decode_seen(&mut self, t: u64, band: &str, dial: u64, mode: &str) {
        self.listened(t, band, dial, mode);
        let Some((key, h)) = self.slot(t, band, dial, mode) else { return };
        self.entry(&key, h).holds_decode = true;
    }

    /// How many slots were dropped for lying outside the times the server takes.
    pub fn out_of_window(&self) -> u64 {
        self.out_of_window
    }

    /// How many decodes were dropped for a value outside a range the server checks.
    pub fn unfit(&self) -> u64 {
        self.unfit
    }

    /// How many slots known to hold a decode (from a UDP Decode, or a decode dropped as
    /// unfit) were dropped because no decode for them came within `HOLD_S`. It counts slots,
    /// `unfit` counts decodes: a slot whose only decode was unfit is in both.
    pub fn missing_decodes(&self) -> u64 {
        self.missing_decodes
    }

    /// Drops everything held and not yet sent.
    pub fn clear(&mut self) {
        self.slots.clear();
        self.last_decoded.clear();
    }

    /// The batches due: at most once a minute, every slot closed by `now` and not yet sent,
    /// one batch per band, mode and dial. A slot that starts at `h` is closed at h + 3
    /// periods, a whole slot after the next one ends: the program may finish decoding it
    /// after the next one began, and a decode is read from the file some seconds after it is
    /// written. Slots the server would refuse for their time are dropped and counted, and so
    /// are slots still waiting for a decode `HOLD_S` after they started.
    pub fn tick(&mut self, now: u64) -> Vec<HeardBatch> {
        if now < self.next_send {
            return Vec::new();
        }
        self.next_send = now + SEND_EVERY_S;
        let window = 2 * now.saturating_sub(OLDEST_S)..=2 * (now + AHEAD_S);
        let mut out = Vec::new();
        for (key, slots) in self.slots.iter_mut() {
            let before = slots.len();
            slots.retain(|h, s| s.sent || s.empty() || window.contains(h));
            self.out_of_window += (before - slots.len()) as u64;
            for s in slots.iter_mut().filter(|(&h, s)| !s.sent && s.waiting() && h + 2 * HOLD_S <= 2 * now).map(|(_, s)| s) {
                s.sent = true;
                self.missing_decodes += 1;
            }
            let period = period_halves(&key.1).expect("only sent modes are kept");
            let mut due = Vec::new();
            for (&h, s) in slots.iter_mut().filter(|(&h, s)| !s.sent && !s.empty() && !s.waiting() && h + 3 * period <= 2 * now) {
                s.sent = true;
                let dec = (!s.tx).then(|| s.dec.clone());
                let sent = s.said.clone().filter(|_| s.tx).unwrap_or_default();
                due.push(HeardSlot { t_half: h, tx: s.tx, dec, inf: s.inferred && !s.tx, sent });
            }
            slots.retain(|&h, s| !(s.sent || s.empty()) || h + 2 * KEEP_S > 2 * now);
            for batch in due.chunks(MAX_SLOTS) {
                out.push(HeardBatch {
                    v: 1, kind: "heard", call: self.call.clone(), me: self.me.clone(), app: self.app.clone(), src: self.src.clone(),
                    band: key.0.clone(), dial: key.2, mode: key.1.clone(), slots: batch.to_vec(),
                });
            }
        }
        self.slots.retain(|_, s| !s.is_empty());
        self.last_decoded.retain(|_, &mut h| h + 2 * KEEP_S > 2 * now && window.contains(&h));
        out.sort_by(|a, b| (&a.band, &a.mode, a.dial, a.slots[0].t_half).cmp(&(&b.band, &b.mode, b.dial, b.slots[0].t_half)));
        out
    }
}
