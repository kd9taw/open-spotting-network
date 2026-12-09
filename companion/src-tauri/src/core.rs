//! The program without its window: what it holds, what it does with each WSJT-X message,
//! when it asks the server for scores, and when it sends what the operator has agreed to.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub use osn_outcome::{has_fresh_reply, REPLY_FRESH_S};
use osn_outcome::{Score, RECOUNT_S};
use osn_wsjtx::Session;
use serde::Serialize;

use crate::http::{Http, Reply};
use crate::outbox::{Outbox, Sent};
use crate::score::{apply_reply, request_body, Backoff};
use crate::settings::{Settings, ANTENNA_KINDS};

/// The name and version sent in every record and as the User-Agent, under the name the
/// server lists the program by.
pub const APP: &str = concat!("osn-companion/", env!("CARGO_PKG_VERSION"));
/// Scores are asked for no more often than this...
pub const SCORE_EVERY_S: u64 = 60;
/// ...except once for each decoded station the operator starts calling that the last request on this
/// band and mode did not name, and then never sooner than this after the request before.
pub const EARLY_GAP_S: u64 = 20;
/// Outcome records are sent no more often than this.
pub const UPLOAD_EVERY_S: u64 = 300;
/// With nothing from WSJT-X for this long, the operator is told what to check.
pub const QUIET_S: u64 = 60;
/// Whether a newer version exists is asked at start and then no more often than this.
pub const UPDATE_EVERY_S: u64 = 24 * 60 * 60;

pub fn url(server: &str, path: &str) -> String {
    format!("{}{path}", server.trim_end_matches('/'))
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ListenerStatus {
    pub ok: bool,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StationView {
    pub call: String,
    pub grid: String,
    pub band: String,
    pub mode: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Row {
    pub call: String,
    /// Absent for a station with no score and for one this install is not shown. The two
    /// are not told apart.
    pub p: Option<f32>,
}

/// A newer version, offered with an Install button. Nothing is downloaded or installed until
/// the operator presses it ("Ask, then install", the owner, 2026-12-08).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UpdateView {
    pub version: String,
    pub installing: bool,
    /// Why the last install failed, in one line. Empty otherwise.
    pub note: String,
}

/// Everything the window shows.
#[derive(Clone, Debug, Serialize)]
pub struct View {
    pub settings: Settings,
    pub antenna_kinds: [&'static str; 7],
    pub listener: ListenerStatus,
    pub station: Option<StationView>,
    pub rows: Vec<Row>,
    pub attribution: String,
    pub score_note: String,
    /// The outbox file's text, with `p` masked where `shown` is false (`outbox::on_screen`).
    pub outbox: String,
    pub upload_note: String,
    /// When the server last took a batch, since the program was opened. Held in memory only.
    pub last_sent: Option<u64>,
    /// Absent unless a newer version is offered.
    pub update: Option<UpdateView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StationDetails<'a> {
    v: u8,
    call: &'a str,
    power_w: Option<f64>,
    antenna: Option<Antenna<'a>>,
    grid: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Antenna<'a> {
    kind: &'a str,
    note: &'a str,
    height_m: Option<f64>,
    direction: Option<&'a str>,
    gain_dbi: Option<f64>,
    mount: Option<&'a str>,
    radials: Option<u32>,
}

/// What became of the station details on "Save": the words for the operator, and whether
/// all went as it should (sent, or nothing new to send).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StationSaved {
    pub note: String,
    pub good: bool,
}

pub struct Core {
    settings: Settings,
    settings_path: PathBuf,
    session: Session,
    outbox: Outbox,
    /// Every score held, shown or not, so they can be marked unseen if scores are switched off.
    scores: HashMap<String, f32>,
    visible: HashMap<String, f32>,
    /// The last second each held score is good for: its reply's time plus the reply's `ttl`.
    good_until: HashMap<String, u64>,
    attribution: String,
    score_note: String,
    backoff: Backoff,
    next_score_at: u64,
    /// When the last score request went.
    last_score_at: Option<u64>,
    /// No score request at all before this, even an early one: a failure's wait or a 429's
    /// Retry-After.
    score_held_until: u64,
    /// The stations named in the last score request on each band and mode.
    asked: HashMap<(&'static str, String), HashSet<String>>,
    /// The stations, by band and mode, an early request has already been made for.
    asked_early: HashSet<(&'static str, String, String)>,
    /// When each recent successful score reply came, for `has_fresh_reply`.
    replies: Vec<u64>,
    upload_note: String,
    last_sent: Option<u64>,
    next_upload_at: u64,
    /// Records the outbox's bounds have dropped since the program was opened.
    dropped: usize,
    /// No station details are sent before this, after a 429 that said how long to wait.
    station_held_until: u64,
    bound: Result<(), String>,
    listening_since: u64,
    last_heard: Option<u64>,
    /// The station details the server last took, as posted. Held in memory only.
    station_sent: Option<(String, String)>,
    next_update_check_at: u64,
    update: Option<UpdateView>,
}

impl Core {
    /// Reads the settings from `config_dir`. What is waiting to be sent lives in `data_dir`.
    pub fn open(config_dir: &Path, data_dir: &Path) -> io::Result<Core> {
        let settings_path = config_dir.join("settings.json");
        let mut settings = Settings::load(&settings_path);
        // The first-run screen is for a first opening with sending on (decision 87). Opened
        // with sending off, it is marked seen, so turning sending on later never shows it.
        if !settings.first_run_seen && !settings.send_outcomes {
            settings.first_run_seen = true;
            // If it cannot be kept, the screen is still not shown this time: the window only
            // shows it while sending is on.
            let _ = settings.save(&settings_path);
        }
        Ok(Core {
            settings,
            settings_path,
            session: Session::new(APP),
            outbox: Outbox::new(data_dir),
            scores: HashMap::new(),
            visible: HashMap::new(),
            good_until: HashMap::new(),
            attribution: String::new(),
            score_note: String::new(),
            backoff: Backoff::default(),
            next_score_at: 0,
            last_score_at: None,
            score_held_until: 0,
            asked: HashMap::new(),
            asked_early: HashSet::new(),
            replies: Vec::new(),
            upload_note: String::new(),
            last_sent: None,
            next_upload_at: 0,
            dropped: 0,
            station_held_until: 0,
            bound: Ok(()),
            listening_since: 0,
            last_heard: None,
            station_sent: None,
            next_update_check_at: 0,
            update: None,
        })
    }

    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// Checks and keeps new settings. Says whether the UDP address or port changed, which
    /// means the listener has to be started again.
    pub fn save_settings(&mut self, mut new: Settings) -> Result<bool, String> {
        new.server = new.server.trim().to_string();
        new.udp_addr = new.udp_addr.trim().to_string();
        new.antenna_note = new.antenna_note.trim().to_string();
        new.grid_fine = new.grid_fine.map(|g| crate::settings::usual_locator(g.trim())).filter(|g| !g.is_empty());
        new.validate()?;
        new.save(&self.settings_path).map_err(|e| format!("The settings could not be saved: {e}"))?;
        if !new.show_scores {
            // The operator can no longer see any score, and the records must say so.
            for (call, p) in self.scores.drain() {
                self.session.set_score(&call, Score { p, shown: false });
            }
            self.visible.clear();
            self.attribution.clear();
        }
        if !new.show_scores && !new.send_outcomes {
            // No more requests, so the next one, whenever it comes, starts afresh.
            self.score_note.clear();
            self.backoff.ok();
            self.next_score_at = 0;
        }
        let moved = (new.udp_addr.as_str(), new.udp_port) != (self.settings.udp_addr.as_str(), self.settings.udp_port);
        self.settings = new;
        Ok(moved)
    }

    /// The operator's answer to the first-run screen (decision 87). "Stop sending" leaves
    /// nothing being sent, so it turns off both switches: with either on, score requests
    /// still go out. "Carry on" changes nothing. Says what `save_settings` says.
    pub fn answer_first_run(&mut self, stop: bool) -> Result<bool, String> {
        let mut s = Settings { first_run_seen: true, ..self.settings.clone() };
        if stop {
            s.send_outcomes = false;
            s.show_scores = false;
        }
        self.save_settings(s)
    }

    /// The listener was started at `now`, or could not be.
    pub fn listening(&mut self, now: u64, bound: Result<(), String>) {
        self.bound = bound;
        self.listening_since = now;
        self.last_heard = None;
    }

    /// One datagram from the UDP socket.
    pub fn datagram(&mut self, now: u64, bytes: &[u8]) {
        self.forget_expired(now);
        if osn_wsjtx::parse(bytes).is_ok() {
            self.last_heard = Some(now);
        }
        self.session.feed(now, bytes);
    }

    /// Drops every score whose reply is older than its `ttl`, so it is neither shown nor
    /// recorded for a call made now.
    fn forget_expired(&mut self, now: u64) {
        let expired: Vec<String> = self.good_until.iter().filter(|(_, &until)| now > until).map(|(call, _)| call.clone()).collect();
        for call in expired {
            self.good_until.remove(&call);
            self.scores.remove(&call);
            self.visible.remove(&call);
            self.session.forget_score(&call);
        }
    }

    /// Settles finished attempts. Their records go to the outbox only if sending is on, and
    /// a call only if a score reply came just before it.
    pub fn tick(&mut self, now: u64) {
        let mut records = self.session.tick(now);
        records.retain(|r| has_fresh_reply(r, &self.replies));
        // An attempt settles within RECOUNT_S of its first call, so older replies cannot matter.
        self.replies.retain(|&r| now < r + RECOUNT_S + REPLY_FRESH_S);
        if let Err(e) = self.outbox.add(&records, self.settings.send_outcomes) {
            self.upload_note = format!("A record could not be written to the outbox: {e}");
        }
        if !records.is_empty() {
            self.trim_outbox(now);
        }
    }

    /// Keeps the outbox within its bounds, counting what that drops.
    fn trim_outbox(&mut self, now: u64) {
        match self.outbox.trim(now) {
            Ok(n) => self.dropped += n,
            Err(e) => self.upload_note = format!("A record could not be written to the outbox: {e}"),
        }
    }

    pub fn delete_unsent(&mut self) -> Result<(), String> {
        self.outbox.clear().map_err(|e| format!("The outbox could not be emptied: {e}"))
    }

    /// The score request to make now, if one is due: where to post it and its body.
    /// Nothing leaves the computer, by any route, until the first-run screen is answered
    /// (decision 102). One is due once a minute, and at once when the operator starts calling
    /// a station decoded here lately that the last request on this band and mode did not
    /// name, so that the call has a
    /// score reply before it (the 180-second rule).
    pub fn score_request(&mut self, now: u64) -> Option<(String, String)> {
        if !self.settings.first_run_seen {
            return None;
        }
        let station = self.session.station();
        let mut targets: Vec<(String, Option<i32>)> = self.session.recent_decodes(now).into_iter().map(|(call, snr)| (call, Some(snr))).collect();
        // The station being called is sent only if it was decoded on this band and mode in the
        // last 300 seconds (owner, 2026-12-06), and then first, so the cut below never drops it.
        let calling = self.session.calling().and_then(|call| targets.iter().position(|(t, _)| *t == call));
        let calling = calling.map(|i| {
            let target = targets.remove(i);
            targets.insert(0, target);
            targets[0].0.clone()
        });
        targets.truncate(crate::score::MAX_TARGETS);
        let early = match (&station, &calling) {
            (Some((_, _, band, mode)), Some(call)) => {
                now >= self.score_held_until
                    && self.last_score_at.is_none_or(|t| now >= t + EARLY_GAP_S)
                    && !self.asked.get(&(*band, mode.clone())).is_some_and(|asked| asked.contains(call))
                    && !self.asked_early.contains(&(*band, mode.clone(), call.clone()))
            }
            _ => false,
        };
        if now < self.next_score_at && !early {
            return None;
        }
        // With nothing decoded there is no request at all, whatever is selected.
        let named: HashSet<String> = targets.iter().map(|(call, _)| call.clone()).collect();
        let body = request_body(&self.settings, station.clone(), targets)?;
        if let Some((_, _, band, mode)) = station {
            if now < self.next_score_at {
                if let Some(call) = calling {
                    self.asked_early.insert((band, mode.clone(), call));
                }
            }
            self.asked.insert((band, mode), named);
        }
        self.last_score_at = Some(now);
        self.next_score_at = now + self.backoff.delay();
        Some((url(&self.settings.server, "/v0/score"), body))
    }

    /// The answer to the request made at `sent_at`.
    /// With "Show scores" off the reply is still used, so records carry their scores, and
    /// nothing is displayed.
    pub fn score_done(&mut self, sent_at: u64, result: Result<Reply, String>) {
        let (show, sending) = (self.settings.show_scores, self.settings.send_outcomes);
        // After a 429, no score request until Retry-After has passed (decision 109).
        let held = result.as_ref().ok().and_then(Reply::wait_s).unwrap_or(0);
        if !show && !sending {
            return; // switched off while the request was on its way
        }
        let mut failed = true;
        let applied = match result {
            Ok(r) if r.ok() => apply_reply(&r.body, &mut self.session, show).inspect(|_| failed = false),
            Ok(r) => Err(r.refusal()),
            Err(e) => Err(format!("the server could not be reached ({e})")),
        };
        match applied {
            Ok(a) => {
                self.good_until.extend(a.all.iter().map(|(call, _)| (call.clone(), sent_at + a.ttl)));
                self.scores.extend(a.all);
                self.visible.extend(a.visible);
                if show {
                    self.attribution = a.attribution;
                }
                self.score_note.clear();
                self.backoff.ok();
                self.replies.push(sent_at);
            }
            Err(e) => {
                self.backoff.failed();
                let wait = self.backoff.delay().max(held).div_ceil(60);
                self.score_note = if sending {
                    // Told even with scores hidden: without a reply, calls make no record.
                    let mut e = e;
                    if let Some(first) = e.get_mut(..1) {
                        first.make_ascii_uppercase();
                    }
                    format!("{e}. Calls made now make no record. Trying again in {wait} minutes.")
                } else {
                    format!("No scores: {e}. Trying again in {wait} minutes.")
                };
            }
        }
        self.next_score_at = sent_at.saturating_add(self.backoff.delay().max(held));
        // A failure's wait holds early requests too; after a success only a Retry-After would.
        self.score_held_until = if failed { self.next_score_at } else { sent_at.saturating_add(held) };
    }

    /// The outcome records to send now, if sending is on and a batch is due.
    pub fn upload_request(&mut self, now: u64) -> Option<(String, Vec<String>)> {
        if !self.settings.first_run_seen || !self.settings.send_outcomes || now < self.next_upload_at {
            return None;
        }
        self.trim_outbox(now);
        let batch = self.outbox.batch();
        if batch.is_empty() {
            return None;
        }
        self.next_upload_at = now + UPLOAD_EVERY_S;
        Some((url(&self.settings.server, "/v0/outcome"), batch))
    }

    pub fn upload_done(&mut self, now: u64, batch: &[String], result: Result<Reply, String>) {
        // After a 429, no upload until Retry-After has passed (decision 109).
        let wait = result.as_ref().ok().and_then(Reply::wait_s).map_or(UPLOAD_EVERY_S, |s| s.max(UPLOAD_EVERY_S));
        self.next_upload_at = self.next_upload_at.max(now.saturating_add(wait));
        self.upload_note = match self.outbox.finish(batch, result) {
            Ok(Sent::Nothing) => String::new(),
            Ok(Sent::Accepted(n)) => {
                self.last_sent = Some(now);
                format!("Sent {n} record(s).")
            }
            Ok(Sent::Refused(n, status)) => format!("The server refused {n} record(s) as invalid ({status}). They were removed."),
            Err(e) => format!("Not sent: {e}. The records are kept and will be tried again in {} minutes.", wait.div_ceil(60)),
        };
    }

    /// The station details as they would be posted, or why they cannot be.
    pub fn station_request(&self) -> Result<(String, String), String> {
        if !self.settings.first_run_seen {
            return Err("Nothing is sent until the first screen is answered.".into());
        }
        if !self.settings.send_outcomes {
            return Err("Station details are sent only while \"Send contact outcomes\" is on.".into());
        }
        let Some((call, grid, _, _)) = self.session.station().filter(|s| !s.0.is_empty() && !s.1.is_empty()) else {
            return Err("WSJT-X has not reported your callsign and locator yet. Start WSJT-X on FT8 or FT4 and try again.".into());
        };
        if let Some(why) = callsign_note(&call) {
            return Err(why);
        }
        let s = &self.settings;
        let details = StationDetails {
            v: 1,
            call: &call,
            power_w: s.power_w,
            antenna: (!s.antenna_kind.is_empty()).then_some(Antenna {
                kind: &s.antenna_kind,
                note: &s.antenna_note,
                height_m: s.antenna_height_m,
                direction: (!s.antenna_direction.is_empty()).then_some(s.antenna_direction.as_str()),
                gain_dbi: s.antenna_gain_dbi,
                mount: (!s.antenna_mount.is_empty()).then_some(s.antenna_mount.as_str()),
                radials: s.antenna_radials,
            }),
            grid: s.grid_fine.as_deref().unwrap_or(&grid),
        };
        Ok((url(&s.server, "/v0/station"), serde_json::to_string(&details).expect("station details are plain data")))
    }

    fn listener_status(&self, now: u64) -> ListenerStatus {
        let (addr, port) = (&self.settings.udp_addr, self.settings.udp_port);
        let fix = format!("In WSJT-X, open Settings → Reporting → UDP Server and set the UDP Server address to {addr} and the UDP Server port number to {port}.");
        if let Err(e) = &self.bound {
            let text = format!(
                "Could not listen on {addr} port {port}: {e}. Another program may already be using that port. \
                 Close it, or choose a different address or port under \"Settings\". {fix} \
                 To let several programs listen at once, use a multicast address such as 224.0.0.1 in both places."
            );
            return ListenerStatus { ok: false, text };
        }
        match self.last_heard {
            Some(t) if now < t + QUIET_S => ListenerStatus { ok: true, text: format!("Hearing WSJT-X on {addr} port {port}.") },
            None if now < self.listening_since + QUIET_S => ListenerStatus { ok: true, text: format!("Listening on {addr} port {port}. Nothing from WSJT-X yet.") },
            _ => ListenerStatus { ok: false, text: format!("Nothing has arrived from WSJT-X on {addr} port {port} for a minute. Is WSJT-X running? {fix}") },
        }
    }

    /// The score the operator may see for `call` at `now`, if one is held and still good.
    fn shown_score(&self, call: &str, now: u64) -> Option<f32> {
        self.visible.get(call).copied().filter(|_| self.good_until.get(call).is_some_and(|&until| now <= until))
    }

    pub fn view(&self, now: u64) -> View {
        View {
            settings: self.settings.clone(),
            antenna_kinds: ANTENNA_KINDS,
            listener: self.listener_status(now),
            station: self.session.station().map(|(call, grid, band, mode)| StationView { call, grid, band: band.to_string(), mode }),
            rows: self.session.recent_calls(now).into_iter().map(|call| Row { p: self.shown_score(&call, now), call }).collect(),
            attribution: self.attribution.clone(),
            score_note: self.session.station().and_then(|(call, ..)| callsign_note(&call)).filter(|_| self.settings.show_scores || self.settings.send_outcomes).unwrap_or_else(|| self.score_note.clone()),
            outbox: crate::outbox::on_screen(&self.outbox.text()),
            upload_note: match self.dropped {
                0 => self.upload_note.clone(),
                n => format!("{n} waiting record(s) were dropped: the outbox keeps at most {}, none older than six days. {}", crate::outbox::MAX_RECORDS, self.upload_note).trim_end().to_string(),
            },
            last_sent: self.last_sent,
            update: self.update.clone(),
        }
    }

    /// Whether to ask now if a newer version exists: at start, then once every
    /// `UPDATE_EVERY_S`, whatever the switches say (the owner, 2026-12-08). Not before the
    /// first-run screen is answered (decision 102), and not while an install is running.
    pub fn update_check_due(&mut self, now: u64) -> bool {
        if !self.settings.first_run_seen || now < self.next_update_check_at || self.update.as_ref().is_some_and(|u| u.installing) {
            return false;
        }
        self.next_update_check_at = now + UPDATE_EVERY_S;
        true
    }

    /// The answer to the check: the newer version, if one exists. A failed check offers
    /// nothing and says nothing.
    pub fn update_checked(&mut self, found: Result<Option<String>, String>) {
        if self.update.as_ref().is_some_and(|u| u.installing) {
            return;
        }
        self.update = found.ok().flatten().map(|version| UpdateView { version, installing: false, note: String::new() });
    }

    /// The operator pressed Install. The version to install, unless none is offered or an
    /// install is already running.
    pub fn install_started(&mut self) -> Option<String> {
        let u = self.update.as_mut().filter(|u| !u.installing)?;
        u.installing = true;
        u.note.clear();
        Some(u.version.clone())
    }

    /// The install failed; the offer stays, so it can be tried again.
    pub fn install_failed(&mut self, error: &str) {
        if let Some(u) = &mut self.update {
            u.installing = false;
            u.note = format!("The update could not be installed: {}.", error.trim_end_matches('.'));
        }
    }
}

/// Why nothing is asked or sent under `call`, if the server would refuse it (decision 121).
/// An empty callsign is WSJT-X not having said yet, which is told elsewhere.
fn callsign_note(call: &str) -> Option<String> {
    (!call.is_empty() && !osn_outcome::is_amateur_call(call)).then(|| {
        format!("WSJT-X gives your callsign as {call}, which is not shaped as an amateur callsign, so nothing is asked of the server. Set My Call under Settings → General in WSJT-X.")
    })
}

/// Makes whatever requests are due. The lock is not held while a request is on its way.
pub fn network_pass(core: &Mutex<Core>, http: &dyn Http, now: u64) {
    let request = core.lock().unwrap().score_request(now);
    if let Some((url, body)) = request {
        let result = http.post_json(&url, &body);
        core.lock().unwrap().score_done(now, result);
    }
    let request = core.lock().unwrap().upload_request(now);
    if let Some((url, batch)) = request {
        let result = http.post_json(&url, &crate::outbox::body(&batch));
        core.lock().unwrap().upload_done(now, &batch, result);
    }
}

/// "Save" on "Station details": keeps the settings on this computer and then, if sending is
/// on and the details differ from those the server last took, posts them once. A failed post
/// leaves the save standing and is not tried again until the next "Save". `Err` means
/// nothing was saved. Also says whether the listener must be started again.
pub fn save_station(core: &Mutex<Core>, http: &dyn Http, settings: Settings, now: u64) -> Result<(bool, StationSaved), String> {
    let moved = core.lock().unwrap().save_settings(settings)?;
    let not_sent = |why: &str, good| Ok((moved, StationSaved { note: format!("Saved on this computer but not sent. {why}"), good }));
    let request = core.lock().unwrap().station_request();
    let request = match request {
        Ok(r) => r,
        Err(why) => return not_sent(&why, false),
    };
    if core.lock().unwrap().station_sent.as_ref() == Some(&request) {
        return not_sent("Nothing has changed since they were last sent.", true);
    }
    // After a 429, no station details until Retry-After has passed (decision 109).
    let held_until = core.lock().unwrap().station_held_until;
    if now < held_until {
        return not_sent(&format!("The server asked to wait {} more minutes.", (held_until - now).div_ceil(60)), false);
    }
    match http.post_json(&request.0, &request.1) {
        Ok(r) if r.ok() => {
            core.lock().unwrap().station_sent = Some(request);
            Ok((moved, StationSaved { note: "Saved on this computer and sent to the server.".into(), good: true }))
        }
        Ok(r) => {
            if let Some(s) = r.wait_s() {
                core.lock().unwrap().station_held_until = now.saturating_add(s);
            }
            not_sent(&format!("T{}. Nothing was saved there.", &r.refusal()[1..]), false)
        }
        Err(e) => not_sent(&format!("The server could not be reached ({e})."), false),
    }
}
