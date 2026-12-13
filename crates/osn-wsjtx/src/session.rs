//! Turns the stream of WSJT-X messages from one station into outcome records.

use std::collections::HashMap;

use osn_outcome::{base_call, Record, Score, Tracker};

use crate::files::decoder_marks;
use crate::{band_of, parse, parse_text, AllTxtLine, LoggedQso, Message, Status, Text};

/// How long a decoded station stays on the list sent for scoring, in seconds: a decode at
/// most this old counts.
const RECENT_S: u64 = 300;
/// How long the slots of past transmissions are remembered: longer than any window a rule
/// looks back over (300 s, "who called first").
const TX_SLOTS_S: u64 = 600;
/// A UDP decode whose slot started longer than this before it arrived, or more than two
/// seconds after (clock skew), is not live: one played back from a recording. It is placed at
/// its arrival, as before the one clock.
pub(crate) const LIVE_S: u64 = 60;

/// Where a decode is placed in time: this many seconds after the start of its slot. Two
/// seconds before the next slot edge, so that a transmission's second of doubt never
/// moves it across a window's end.
fn decode_after_slot_s(mode: &str) -> u64 {
    if mode == "FT4" { 6 } else { 13 }
}

/// The slot a transmission that began at `t` belongs to, as the slot's start in half
/// seconds. A line stamped up to a second before the edge (keyed early, or an FT4 edge on
/// the half second) belongs to the slot that starts there.
pub(crate) fn tx_slot(t: u64, mode: &str) -> u64 {
    let len = if mode == "FT4" { 15 } else { 30 };
    (2 * t + 2) / len * len
}

/// The second a slot started, from the time of day WSJT-X gives it and the arrival time:
/// the day that puts it nearest the arrival.
pub(crate) fn slot_start_near(now: u64, time_of_day: u32) -> u64 {
    let day = now - now % 86_400;
    [day.saturating_sub(86_400), day, day + 86_400]
        .map(|d| d + u64::from(time_of_day))
        .into_iter()
        .min_by_key(|t| t.abs_diff(now))
        .expect("three days")
}

/// The station picked or being called, from a Status: the message ready to send says whom;
/// a WSJT-X too old to say gives the DX call.
fn picked(s: &Status) -> Option<String> {
    match s.tx_message.as_deref().map(parse_text) {
        Some(Text::Directed { to, .. }) => Some(base_call(&to)),
        Some(Text::Cq { .. }) => None,
        Some(Text::Unknown) | None => Some(base_call(&s.dx_call)).filter(|c| !c.is_empty()),
    }
}

struct Station {
    call: String,
    grid: String,
    band: &'static str,
    mode: String,
}

pub struct Session {
    app: String,
    tracker: Option<Tracker>,
    station: Option<Station>,
    transmitting: bool,
    scores: HashMap<String, Score>,
    /// Each station decoded lately, by band, mode and base callsign: when it was last
    /// decoded there, and its signal report then. Kept per band and mode, so that a request
    /// never lists, or gives a dB for, a station heard on another.
    recent: HashMap<(&'static str, String, String), (u64, i32)>,
    /// The station the operator is calling or has picked to call, from WSJT-X's Status.
    calling: Option<String>,
    /// My base callsign and locator from WSJT-X's settings, for the files.
    me: Option<(String, String)>,
    /// Whether a UDP decode is timed by its slot rather than by its arrival.
    slot_clock: bool,
    /// The slots of the transmissions of the last `TX_SLOTS_S`, and whether each came from
    /// ALL.TXT. Across a change of source, or a file read again, a slot holds at most one
    /// transmission (owner, 2026-12-09).
    tx_slots: HashMap<u64, bool>,
    /// The callsign my own transmissions in ALL.TXT carry, when it is not the one the settings
    /// give. No record is made while it differs.
    other_call: Option<String>,
}

impl Session {
    /// `app` names the client and its version, as "osn-companion/0.1".
    pub fn new(app: &str) -> Self {
        Self {
            app: app.to_string(),
            tracker: None,
            station: None,
            transmitting: false,
            scores: HashMap::new(),
            recent: HashMap::new(),
            calling: None,
            me: None,
            slot_clock: false,
            tx_slots: HashMap::new(),
            other_call: None,
        }
    }

    /// The one clock for UDP: when on, a decode's time is its slot start plus 13 s (FT4:
    /// 6 s), as the files give it, rather than the time it arrived. Off unless turned on.
    pub fn set_slot_clock(&mut self, on: bool) {
        self.slot_clock = on;
    }

    /// My callsign and locator, as WSJT-X's settings give them. The files need it: unlike
    /// UDP, their lines do not say whose station wrote them.
    /// Changed settings start a new tracker, so no record carries a callsign or locator that
    /// is no longer the station's.
    pub fn set_my_station(&mut self, call: &str, grid: &str) {
        let grid: String = grid.chars().take(4).collect::<String>().to_ascii_uppercase();
        let me = (base_call(call), grid);
        if self.tracker.is_none() || self.me.as_ref().is_some_and(|m| *m != me) {
            self.tracker = Some(Tracker::new(call, &me.1, &self.app));
            self.other_call = None;
        }
        self.me = Some(me);
    }

    /// The score the client holds for a station, to be recorded if that station is called.
    pub fn set_score(&mut self, call: &str, score: Score) {
        self.scores.insert(base_call(call), score);
    }

    /// Drops the score held for a station, as when the reply it came in has expired.
    pub fn forget_score(&mut self, call: &str) {
        self.scores.remove(&base_call(call));
    }

    /// One datagram from WSJT-X, and the time it arrived. Anything unreadable is ignored.
    pub fn feed(&mut self, now: u64, datagram: &[u8]) {
        match parse(datagram) {
            Ok(Message::Status(s)) => {
                let (Some(band), true) = (band_of(s.dial_hz), matches!(s.mode.as_str(), "FT8" | "FT4")) else {
                    self.station = None;
                    self.calling = None;
                    self.transmitting = s.transmitting;
                    return;
                };
                let grid: String = s.de_grid.chars().take(4).collect::<String>().to_ascii_uppercase();
                if self.tracker.is_none() && !grid.is_empty() && !s.de_call.is_empty() {
                    // A WSJT-X too old to say what it is sending is recorded as such.
                    let app = if s.tx_message.is_none() { format!("{}+dxcall", self.app) } else { self.app.clone() };
                    self.tracker = Some(Tracker::new(&s.de_call, &grid, &app));
                }
                self.station = Some(Station { call: base_call(&s.de_call), grid, band, mode: s.mode.clone() });
                self.calling = picked(&s);
                let started = s.transmitting && !self.transmitting;
                self.transmitting = s.transmitting;
                if !started {
                    return;
                }
                // The files already gave a transmission in this slot. UDP alone counts a halt
                // and re-key in one slot twice, as it always has.
                let slot = tx_slot(now, &s.mode);
                if self.tx_slots.get(&slot) == Some(&true) {
                    return;
                }
                self.remember_tx_slot(slot, false);
                match s.tx_message.as_deref() {
                    Some(text) => self.transmitted(now, text),
                    None if !s.dx_call.is_empty() => {
                        if let Some(tracker) = self.tracker.as_mut() {
                            tracker.on_tx(now, &s.dx_call, band, &s.mode, self.scores.get(&base_call(&s.dx_call)).copied());
                        }
                    }
                    None => {}
                }
            }
            Ok(Message::Decode(d)) => {
                let Some(station) = &self.station else { return };
                let slot_start = slot_start_near(now, d.time_of_day);
                let live = slot_start <= now + 2 && now <= slot_start + LIVE_S;
                let t = if self.slot_clock && live { slot_start + decode_after_slot_s(&station.mode) } else { now };
                self.decoded(t, d.snr, &d.message);
            }
            Ok(Message::QsoLogged(q)) => {
                if let Some(band) = band_of(q.dial_hz) {
                    self.logged(q.time_off, &q.dx_call, band, &q.mode);
                }
            }
            Ok(Message::Other(_)) | Err(_) => {}
        }
    }

    /// One line of WSJT-X's ALL.TXT. A decode is placed on the one clock, 13 s into its
    /// slot (FT4: 6 s); a transmission at its own second, and only the first line in a
    /// slot is a transmission. Lines from before my station is known are dropped.
    pub fn feed_line(&mut self, line: &AllTxtLine) {
        let (AllTxtLine::Rx { dial_hz, mode, .. } | AllTxtLine::Tx { dial_hz, mode, .. }) = line;
        let (Some(band), true) = (band_of(*dial_hz), matches!(mode.as_str(), "FT8" | "FT4")) else { return };
        let me = self.me.clone().or_else(|| self.station.as_ref().map(|s| (s.call.clone(), s.grid.clone())));
        let Some((call, grid)) = me else { return };
        self.station = Some(Station { call, grid, band, mode: mode.clone() });
        match line {
            AllTxtLine::Rx { slot_start, snr, message, .. } => self.decoded(slot_start + decode_after_slot_s(mode), *snr, message),
            AllTxtLine::Tx { t, message, .. } => {
                let from = match parse_text(message) {
                    Text::Cq { from } | Text::Directed { from, .. } => Some(base_call(&from)),
                    Text::Unknown => None,
                };
                if let Some(from) = from {
                    let mine = self.station.as_ref().is_some_and(|s| s.call == from);
                    self.other_call = (!mine).then_some(from);
                }
                if self.other_call.is_some() {
                    return;
                }
                let slot = tx_slot(*t, mode);
                if self.tx_slots.contains_key(&slot) {
                    return;
                }
                self.remember_tx_slot(slot, true);
                self.transmitted(*t, message);
            }
        }
    }

    /// One datagram from WSJT-X while its files are the source: only the station picked
    /// and not yet called is taken from it, for the display, and my callsign and locator
    /// while the settings file has not given them. It feeds no rule.
    pub fn note_picked(&mut self, datagram: &[u8]) {
        if let Ok(Message::Status(s)) = parse(datagram) {
            let band = band_of(s.dial_hz).filter(|_| matches!(s.mode.as_str(), "FT8" | "FT4"));
            self.calling = band.and(picked(&s));
            let grid: String = s.de_grid.chars().take(4).collect::<String>().to_ascii_uppercase();
            if let (Some(band), None, false) = (band, &self.me, s.de_call.is_empty() || grid.is_empty()) {
                if self.tracker.is_none() {
                    // The files give the transmissions, so the record is not marked `+dxcall`.
                    self.tracker = Some(Tracker::new(&s.de_call, &grid, &self.app));
                }
                self.station = Some(Station { call: base_call(&s.de_call), grid, band, mode: s.mode.clone() });
            }
        }
    }

    fn remember_tx_slot(&mut self, slot: u64, from_files: bool) {
        // Slots are counted in half seconds.
        self.tx_slots.retain(|&s, _| s + 2 * TX_SLOTS_S > slot);
        self.tx_slots.entry(slot).or_insert(from_files);
    }

    /// One contact from WSJT-X's wsjtx_log.adi.
    pub fn feed_logged(&mut self, qso: &LoggedQso) {
        self.logged(qso.time_off, &qso.call, qso.band, &qso.mode);
    }

    /// I began transmitting `text` at `t`, on the current band and mode.
    fn transmitted(&mut self, t: u64, text: &str) {
        let (Some(station), Some(tracker)) = (&self.station, self.tracker.as_mut()) else { return };
        match parse_text(text) {
            Text::Cq { .. } => tracker.on_cq(t),
            Text::Directed { to, .. } => tracker.on_tx(t, &to, station.band, &station.mode, self.scores.get(&base_call(&to)).copied()),
            Text::Unknown => {}
        }
    }

    /// My radio decoded `message`, placed at `t`, on the current band and mode. The
    /// decoder's marks after the message are not part of it: an RR73 decoded with a-priori
    /// information, or of low confidence, ends the exchange as a plain one does.
    fn decoded(&mut self, t: u64, snr: i32, message: &str) {
        let (Some(station), Some(tracker)) = (&self.station, self.tracker.as_mut()) else { return };
        let message = decoder_marks(message, 37).map_or_else(|| message.to_string(), |(m, _, _)| m);
        let (from, to_me, end) = match parse_text(&message) {
            Text::Cq { from } => (from, false, false),
            Text::Directed { to, from, end } => (from, base_call(&to) == station.call, end),
            Text::Unknown => return,
        };
        tracker.on_decode(t, &from, snr, to_me, station.band);
        if to_me && end {
            tracker.on_sign_off(t, &from, station.band, &station.mode);
        }
        self.recent.insert((station.band, station.mode.clone(), base_call(&from)), (t, snr));
    }

    fn logged(&mut self, time_off: u64, call: &str, band: &str, mode: &str) {
        if let Some(tracker) = self.tracker.as_mut() {
            tracker.on_logged(time_off, call, band, mode);
        }
    }

    /// Finished records, each given once. None while my transmissions carry another
    /// callsign than the settings give.
    pub fn tick(&mut self, now: u64) -> Vec<Record> {
        self.recent.retain(|_, (t, _)| now <= *t + RECENT_S);
        let records = self.tracker.as_mut().map(|t| t.tick(now)).unwrap_or_default();
        if self.other_call.is_some() { Vec::new() } else { records }
    }

    /// The callsign my own transmissions in ALL.TXT carry, when it is not the one the
    /// settings give.
    pub fn other_call(&self) -> Option<String> {
        self.other_call.clone()
    }

    /// The stations decoded on the current band and mode in the last five minutes, in
    /// order, each with the signal report of its latest decode there.
    pub fn recent_decodes(&self, now: u64) -> Vec<(String, i32)> {
        let Some(station) = &self.station else { return Vec::new() };
        let mut calls: Vec<(String, i32)> = self
            .recent
            .iter()
            .filter(|((band, mode, _), (t, _))| *band == station.band && *mode == station.mode && now <= t + RECENT_S)
            .map(|((_, _, call), (_, snr))| (call.clone(), *snr))
            .collect();
        calls.sort();
        calls
    }

    /// The callsigns of `recent_decodes`.
    pub fn recent_calls(&self, now: u64) -> Vec<String> {
        self.recent_decodes(now).into_iter().map(|(call, _)| call).collect()
    }

    /// The base callsign of the station the operator is calling or has picked to call.
    pub fn calling(&self) -> Option<String> {
        self.calling.clone()
    }

    /// My callsign, four-character locator, band and mode, once WSJT-X has said.
    pub fn station(&self) -> Option<(String, String, &'static str, String)> {
        self.station.as_ref().map(|s| (s.call.clone(), s.grid.clone(), s.band, s.mode.clone()))
    }
}
