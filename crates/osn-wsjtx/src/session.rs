//! Turns the stream of WSJT-X messages from one station into outcome records.

use std::collections::HashMap;

use osn_outcome::{base_call, Record, Score, Tracker};

use crate::{band_of, parse, parse_text, Message, Text};

/// How long a decoded station stays on the list sent for scoring, in seconds: a decode at
/// most this old counts.
const RECENT_S: u64 = 300;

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
        }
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
                // The message ready to send says whom; a WSJT-X too old to say gives the DX call.
                self.calling = match s.tx_message.as_deref().map(parse_text) {
                    Some(Text::Directed { to, .. }) => Some(base_call(&to)),
                    Some(Text::Cq { .. }) => None,
                    Some(Text::Unknown) | None => Some(base_call(&s.dx_call)).filter(|c| !c.is_empty()),
                };
                let started = s.transmitting && !self.transmitting;
                self.transmitting = s.transmitting;
                let Some(tracker) = self.tracker.as_mut().filter(|_| started) else { return };
                match s.tx_message.as_deref().map(parse_text) {
                    Some(Text::Cq { .. }) => tracker.on_cq(now),
                    Some(Text::Directed { to, .. }) => tracker.on_tx(now, &to, band, &s.mode, self.scores.get(&base_call(&to)).copied()),
                    Some(Text::Unknown) => {}
                    None if !s.dx_call.is_empty() => tracker.on_tx(now, &s.dx_call, band, &s.mode, self.scores.get(&base_call(&s.dx_call)).copied()),
                    None => {}
                }
            }
            Ok(Message::Decode(d)) => {
                let (Some(station), Some(tracker)) = (&self.station, self.tracker.as_mut()) else { return };
                let (from, to_me, end) = match parse_text(&d.message) {
                    Text::Cq { from } => (from, false, false),
                    Text::Directed { to, from, end } => (from, base_call(&to) == station.call, end),
                    Text::Unknown => return,
                };
                tracker.on_decode(now, &from, d.snr, to_me, station.band);
                if to_me && end {
                    tracker.on_sign_off(now, &from, station.band, &station.mode);
                }
                self.recent.insert((station.band, station.mode.clone(), base_call(&from)), (now, d.snr));
            }
            Ok(Message::QsoLogged(q)) => {
                if let (Some(band), Some(tracker)) = (band_of(q.dial_hz), self.tracker.as_mut()) {
                    tracker.on_logged(q.time_off, &q.dx_call, band, &q.mode);
                }
            }
            Ok(Message::Other(_)) | Err(_) => {}
        }
    }

    /// Finished records, each given once.
    pub fn tick(&mut self, now: u64) -> Vec<Record> {
        self.recent.retain(|_, (t, _)| now <= *t + RECENT_S);
        self.tracker.as_mut().map(|t| t.tick(now)).unwrap_or_default()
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
