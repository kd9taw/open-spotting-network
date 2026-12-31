//! The program without its window: what it holds, what it does with each WSJT-X message,
//! when it asks the server for scores, and when it sends what the operator has agreed to.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub use osn_outcome::{has_fresh_reply, REPLY_FRESH_S};
use osn_outcome::{Score, RECOUNT_S};
use osn_outcome::heard::{HeardBuilder, SEND_EVERY_S as HEARD_EVERY_S};
use osn_wsjtx::HeardReader;
use osn_wsjtx::{Message, ProgramSettings, Session};
use serde::Serialize;

use crate::history::{self, Group, Kept as KeptDay, Ledger, Trip};
use crate::history_words as history_words;
use crate::live_hours::{LiveHours, Noted, HOLD_S};

use crate::files::{Event, FileState, Program, Reader};
use crate::heard_outbox::{HeardOutbox, Kept, Settled};
use crate::heard_words as words;
use crate::http::{Http, Reply};
use crate::listener::BindError;
use crate::wsjtx_ini::Sender;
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
/// With nothing from WSJT-X for this long, the operator is told what to check. Also how long
/// ALL.TXT may go without a line that can be read before UDP feeds the rules instead.
pub const QUIET_S: u64 = 60;
/// With nothing that can be read from any source for this long since reading began, the
/// operator is asked whether the program is running.
pub const NOTHING_S: u64 = 120;
/// How to have the Companion hear WSJT-X over UDP, without taking its port from anyone,
/// when WSJT-X's files are not on this computer.
pub const LISTEN_TOO: &str = "If WSJT-X runs on another computer, set it and the programs that listen to it to a multicast address such as 224.0.0.73, or enter the address and port it is forwarded to, such as GridTracker's \"Forward UDP Messages\", under \"Settings\".";
/// Whether a newer version exists is asked at start and then no more often than this.
pub const UPDATE_EVERY_S: u64 = 24 * 60 * 60;
/// After a failed `heard` request the next waits this long, doubling with each failure in a
/// row up to `HEARD_LONGEST_WAIT_S`.
pub const HEARD_FIRST_WAIT_S: u64 = 120;
pub const HEARD_LONGEST_WAIT_S: u64 = 900;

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
    /// Whether the one-time notice for those upgrading from 0.2.x is shown.
    pub upgrade_notice: bool,
    /// This computer's clock is behind the moment the first screen was passed, so nothing is
    /// read yet: the listener line says why, and the strip says "Not reading yet".
    pub not_reading: bool,
    /// What the radio decodes: its switch, notice, words and counts.
    pub heard: HeardView,
    /// The history upload: its button, progress and the callsigns to tick.
    pub history: HistoryView,
}

/// What the window shows of the history upload.
#[derive(Clone, Debug, Serialize)]
pub struct HistoryView {
    /// The button can be used: the first screen passed, "Take part in OSN" and "Send what my
    /// radio decodes" on.
    pub available: bool,
    /// `idle`, `reading`, `sending`, `paused` or `done`.
    pub phase: String,
    /// What the run has done, in one line. Empty before the first press.
    pub line: String,
    pub note: String,
    pub groups: Vec<HistoryGroup>,
    /// Days whose own transmissions show no locator, and are not sent yet: empty during a run.
    pub locate: Vec<HistoryLocate>,
    /// The folder chosen, in words. Empty for none.
    pub folder: String,
    pub unreadable: u64,
    pub refused: u64,
    /// The one-time notice asking an install that sent history under 0.4.0 to send it again.
    pub notice: bool,
    pub words: history_words::Words,
}

#[derive(Clone, Debug, Serialize)]
pub struct HistoryGroup {
    pub group: String,
    pub label: String,
    pub ticked: bool,
}

/// Some of one callsign's days that show no locator: those with the same answer so far.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct HistoryLocate {
    /// The callsign as listed, or empty for days whose transmissions show none.
    pub call: String,
    pub label: String,
    pub from: String,
    pub to: String,
    /// The locator given for them, or empty.
    pub given: String,
    /// What the box starts with: `given`, or the locator set in the decoding program now.
    pub grid: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Phase {
    #[default]
    Idle,
    Reading,
    Sending,
    Paused,
    Done,
}

/// The history upload's state. Held in memory but for the ledger: a run never starts by
/// itself, not even after a restart.
#[derive(Default)]
struct HistoryRun {
    phase: Phase,
    /// A pass is under way on the history thread.
    busy: bool,
    note: String,
    ledger: Ledger,
    groups: Vec<Group>,
    /// Days that show no locator and are not sent yet: the callsign as listed, and the day.
    /// Kept from run to run, so that an answer can be put right until its day is sent.
    unlocated: BTreeSet<(String, String)>,
    /// The folder the operator chose, read beside the usual ones. Never kept on disk.
    folder: Option<Trip>,
    /// The locator set in the decoding program when the run started.
    grid: String,
    files: u64,
    bytes: u64,
    from: String,
    sent: u64,
    held: u64,
    skipped: u64,
    waiting: u64,
    settings: u64,
    refused: u64,
    unreadable: u64,
    /// Lines of the folder left out as sent live, or perhaps; none without a folder.
    left_out: Option<u64>,
}

/// What a history pass needs from the core when it starts.
pub struct HistoryJob {
    pub url: String,
    /// This install's key, sent with every part.
    pub key: String,
    pub call: String,
    pub grid: String,
    /// Nothing stamped at or after this is sent: live `heard` holds it.
    pub before: u64,
    pub folder: Option<Trip>,
    /// The hours sent live, with those waiting to be.
    pub noted: Noted,
    pub data_dir: PathBuf,
}

/// What became of one request of the history upload.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum HistoryOutcome {
    Stored,
    Held,
    Refused,
    /// The run stopped: off, a limit, or no reply. The note says why.
    Stop,
}

/// What the window shows of the `heard` record.
#[derive(Clone, Debug, Serialize)]
pub struct HeardView {
    /// Being sent: switched on, and the first screen passed.
    pub on: bool,
    /// How the box on the first screen starts: ticked unless a saved "off" says otherwise.
    pub first_run_ticked: bool,
    /// The one-time notice for an install the update turned on.
    pub notice: bool,
    pub words: crate::heard_words::Words,
    /// Each count, after its label.
    pub panel: Vec<(String, u64)>,
    /// What went wrong with the last attempt to send. Empty when all is well.
    pub note: String,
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
    bound: Result<(), BindError>,
    /// Where each WSJT-X and JTDX settings file that can be read says the program sends.
    senders: Vec<Sender>,
    /// Joining a multicast group takes its port on every address, as on Windows, where a
    /// socket cannot be bound to the group itself.
    joins_every_address: bool,
    listening_since: u64,
    last_heard: Option<u64>,
    /// The station details the server last took, as posted. Held in memory only.
    station_sent: Option<(String, String)>,
    next_update_check_at: u64,
    update: Option<UpdateView>,
    data_dir: PathBuf,
    /// How each folder of WSJT-X and JTDX is being read, once the first screen is passed.
    files: Vec<FileState>,
    /// The instance whose files are used: one at a time, kept until it goes quiet.
    chosen: Option<String>,
    /// What each instance's settings file says, by the instance's name.
    programs: HashMap<String, ProgramSettings>,
    /// When a decode last came over UDP.
    last_udp_decode: Option<u64>,
    heard_outbox: HeardOutbox,
    /// The hours whose decodes were sent live (decision 273).
    live_hours: LiveHours,
    /// Builds the `heard` batches while sending them is on, for one station, decoding
    /// program and source at a time.
    heard: Option<(HeardKey, HeardReader)>,
    heard_counts: HeardCounts,
    heard_note: String,
    /// No `heard` request before this.
    next_heard_at: u64,
    /// The wait after the last failure in a row; 0 after a success.
    heard_wait: u64,
    /// `heard_outbox.clears()` when the last batch was taken for sending.
    heard_taken_at: u64,
    history: HistoryRun,
    /// This install's key for the history upload (`settings::install_key`). Never shown. `Err`
    /// holds why there is none: then no history is sent.
    install_key: Result<String, String>,
}

/// My callsign, my four-character locator, the decoding program, and whether its decodes come
/// over UDP rather than from ALL.TXT.
type HeardKey = (String, String, &'static str, bool);

/// Counted since the program was opened.
#[derive(Default)]
struct HeardCounts {
    slots: u64,
    decodes: u64,
    refused: u64,
    dropped: u64,
    /// The counts of readers already let go.
    missing: u64,
    unreadable: u64,
    out_of_window: u64,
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
        // Passed the first screen, and no file read yet: settings left by 0.2.x. The notice
        // is due until OK is pressed, whatever is read meanwhile; reading does not wait for
        // it, as what is sent is unchanged and the first screen was passed. Kept with the
        // next save, the moment reading begins; until then each start decides the same.
        if settings.upgrade_notice.is_none() && settings.first_run_seen && settings.files_from.is_none() {
            settings.upgrade_notice = Some(true);
        }
        // Passed the first screen before the `heard` record existed: turned on, and told so
        // once (decision 167), unless outcomes were stopped, which is a stop of everything.
        // Kept at once; if it cannot be, the next start decides the same.
        if settings.first_run_seen && settings.send_heard.is_none() {
            settings.send_heard = Some(settings.send_outcomes);
            settings.heard_notice = Some(settings.send_outcomes);
            let _ = settings.save(&settings_path);
        }
        // Passed the first screen before the main switch (the owner, 2026-12-13): on if any of
        // the three switches is, off otherwise; each of them keeps what it says. Kept at once.
        if settings.first_run_seen && settings.take_part.is_none() {
            settings.take_part = Some(settings.send_outcomes || settings.show_scores || settings.send_heard == Some(true));
            let _ = settings.save(&settings_path);
        }
        // Decision 212 (answer 5): history sent under 0.4.0 carries no text of my transmissions,
        // so an install that had sent some is asked, once, to send it again. Decided on the
        // first opening after the first screen, from the ledger 0.4.0 left; kept at once.
        let ledger = Ledger::load(data_dir);
        let heard_outbox = HeardOutbox::new(data_dir);
        let live_hours = LiveHours::open(config_dir, data_dir, settings.hours_from, &heard_outbox.batch());
        if settings.first_run_seen && settings.history_notice.is_none() {
            settings.history_notice = Some(!ledger.done.is_empty());
            let _ = settings.save(&settings_path);
        }
        Ok(Core {
            settings,
            settings_path,
            session: {
                // One clock for every source (owner, 2026-12-09).
                let mut session = Session::new(APP);
                session.set_slot_clock(true);
                session
            },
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
            senders: Vec::new(),
            joins_every_address: cfg!(windows),
            listening_since: 0,
            last_heard: None,
            station_sent: None,
            next_update_check_at: 0,
            update: None,
            data_dir: data_dir.to_path_buf(),
            files: Vec::new(),
            chosen: None,
            programs: HashMap::new(),
            last_udp_decode: None,
            heard_outbox,
            live_hours,
            heard: None,
            heard_counts: HeardCounts::default(),
            heard_note: String::new(),
            next_heard_at: 0,
            heard_taken_at: 0,
            heard_wait: 0,
            history: HistoryRun { ledger, ..HistoryRun::default() },
            install_key: crate::settings::install_key(config_dir),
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
        // The program sets these, never the window.
        new.files_from = self.settings.files_from;
        new.upgrade_notice = self.settings.upgrade_notice;
        new.heard_notice = self.settings.heard_notice;
        new.heard_from = self.settings.heard_from;
        new.hours_from = self.settings.hours_from;
        new.history_notice = self.settings.history_notice;
        new.validate()?;
        new.save(&self.settings_path).map_err(|e| format!("The settings could not be saved: {e}"))?;
        if !new.shows_scores() {
            // The operator can no longer see any score, and the records must say so.
            for (call, p) in self.scores.drain() {
                self.session.set_score(&call, Score { p, shown: false });
            }
            self.visible.clear();
            self.attribution.clear();
        }
        if !new.shows_scores() && !new.sends_outcomes() {
            // No more requests, so the next one, whenever it comes, starts afresh.
            self.score_note.clear();
            self.backoff.ok();
            self.next_score_at = 0;
        }
        let moved = (new.udp_addr.as_str(), new.udp_port) != (self.settings.udp_addr.as_str(), self.settings.udp_port);
        let outcomes_stopped = self.settings.sends_outcomes() && !new.sends_outcomes();
        self.settings = new;
        if outcomes_stopped {
            // Decision 212: what I sent goes with my transmitting slots only while outcomes
            // are sent. Taken out of what waits; a batch already taken is not posted.
            if let Some((_, r)) = self.heard.as_mut() {
                r.set_tx_text(false, None);
            }
            if let Err(e) = self.heard_outbox.strip_sent() {
                self.heard_note = words::note_unwritten(&e.to_string());
            }
        }
        if !self.settings.sends_heard() {
            // Either switch off pauses a history run: nothing more is sent until it is pressed again.
            if matches!(self.history.phase, Phase::Reading | Phase::Sending) {
                self.history.phase = Phase::Paused;
                self.history.note = history_words::NOTE_SWITCHED_OFF.to_string();
            }
            // While it is off nothing is kept, nor anything waiting sent.
            self.let_heard_go();
            if let Err(e) = self.heard_outbox.clear() {
                self.heard_note = words::note_unwritten(&e.to_string());
            }
            self.note_dropped();
        }
        Ok(moved)
    }

    /// The operator's answer to the first-run screen (decision 87). "Stop sending" leaves
    /// nothing being sent: it turns the main switch, "Take part in OSN", off. "Carry on" turns
    /// it on. Says what `save_settings` says.
    pub fn answer_first_run(&mut self, stop: bool) -> Result<bool, String> {
        self.answer_first_run_heard(stop, true)
    }

    /// The same, with the first screen's box for what the radio decodes as the operator left
    /// it: ticked unless unticked (decision 167). The three switches keep what they say, so
    /// that turning the main switch on later takes part as "Carry on" would have.
    pub fn answer_first_run_heard(&mut self, stop: bool, heard: bool) -> Result<bool, String> {
        // Passed on 0.3.0 or later: not an upgrader, and the box was seen.
        self.settings.upgrade_notice.get_or_insert(false);
        // Passed on this version: no history was sent under 0.4.0 (decision 212).
        self.settings.history_notice.get_or_insert(false);
        self.settings.heard_notice = Some(false);
        let s = Settings { first_run_seen: true, take_part: Some(!stop), send_heard: Some(heard), ..self.settings.clone() };
        self.save_settings(s)
    }

    /// The operator pressed OK on the notice that what the radio decodes is now sent: it is
    /// never shown again.
    pub fn heard_notice_seen(&mut self) -> Result<(), String> {
        let s = Settings { heard_notice: Some(false), ..self.settings.clone() };
        s.save(&self.settings_path).map_err(|e| format!("The settings could not be saved: {e}"))?;
        self.settings = s;
        Ok(())
    }

    /// Whether what the radio decodes is being sent: switched on, and the first screen passed.
    pub fn heard_on(&self) -> bool {
        self.settings.first_run_seen && self.settings.sends_heard()
    }

    /// The reader building `heard` batches, while sending them is on and my station is known.
    /// One reader per station, decoding program and source: a change starts a new one. Its
    /// decodes come from ALL.TXT once the files have given a line, and from UDP before that or
    /// without the files; either way from what the Companion already reads, never a port of
    /// its own.
    fn heard_reader(&mut self, now: u64) -> Option<&mut HeardReader> {
        if !self.heard_on() {
            self.let_heard_go();
            return None;
        }
        let files = self.read_from().filter(|f| f.last_read.is_some());
        let station = files.and_then(|f| self.identity(f)).or_else(|| self.session.station().map(|(call, grid, ..)| (call, grid)));
        let (call, grid) = station.filter(|(call, grid)| callsign_note(call).is_none() && !call.is_empty() && grid.len() >= 4)?;
        let key: HeardKey = (call, grid.chars().take(4).collect::<String>().to_ascii_uppercase(), files.map_or(Program::Wsjtx, |f| f.program).name(), files.is_none());
        let program = files.and_then(|f| self.programs.get(&f.name)).cloned();
        // Reading the files, nothing stamped before the consent moment is used, from them or
        // from UDP. Reading UDP alone, the moment holds nothing back.
        let floor = if key.3 { 0 } else { self.settings.files_from.unwrap_or(0) };
        if self.heard.as_ref().is_none_or(|(k, _)| *k != key) {
            // The first reader marks where history stops: a minute back, as a line read now
            // may be stamped up to then. Kept once; if it cannot be, history stops here anyway.
            if self.settings.heard_from.is_none() {
                self.settings.heard_from = Some((now / 60 * 60).saturating_sub(60));
                let _ = self.settings.save(&self.settings_path);
            }
            // If the note cannot be written now, it is tried again before anything is sent.
            let _ = self.live_hours.begin(now).map(|()| self.keep_hours_from());
            self.let_heard_go();
            let builder = HeardBuilder::new(&key.0, &key.1, APP, key.2);
            let reader = if key.3 { HeardReader::from_udp(builder) } else { HeardReader::new(builder) };
            self.heard = Some((key, reader));
        }
        let (tx_text, power_w) = (self.settings.sends_outcomes(), self.settings.power_w);
        let (_, reader) = self.heard.as_mut()?;
        reader.set_floor(floor);
        if let Some(p) = program {
            reader.program_settings(&p);
        }
        // Decisions 202 and 212: what I sent, only while "Send contact outcomes" is on.
        reader.set_tx_text(tx_text, power_w);
        Some(reader)
    }

    /// Lets the reader go, keeping its counts.
    fn let_heard_go(&mut self) {
        if let Some((_, r)) = self.heard.take() {
            self.heard_counts.missing += r.missing_decodes();
            self.heard_counts.unreadable += r.unreadable();
            self.heard_counts.out_of_window += r.out_of_window();
        }
    }

    /// The `heard` batches to send now, if sending them is on and a request is due: at most
    /// once a minute, and later after a failure or while the server asked to wait. Batches
    /// the server would refuse for their age are dropped first.
    pub fn heard_request(&mut self, now: u64) -> Option<(String, Vec<String>)> {
        if !self.heard_on() || now < self.next_heard_at {
            return None;
        }
        self.trim_heard(now);
        let batch = self.heard_outbox.batch();
        if batch.is_empty() {
            return None;
        }
        // An hour that cannot be noted waits, a day after it was heard at most, or until very many
        // wait: then it goes, and is noted at the next write that works.
        let noted = self.note_live_hours(now, &batch);
        if let Err(e) = noted.or_else(|e| if self.heard_outbox.half_full() || self.heard_outbox.oldest().is_some_and(|t| now >= t.saturating_add(HOLD_S)) { Ok(()) } else { Err(e) }) {
            self.live_hours.never_left();
            let wait = self.heard_waits();
            self.next_heard_at = now + wait;
            self.heard_note = words::note_failed(&words::hour_not_noted(&e.to_string()), wait.div_ceil(60));
            return None;
        }
        self.next_heard_at = now + HEARD_EVERY_S;
        self.heard_taken_at = self.heard_outbox.clears();
        Some((url(&self.settings.server, "/v0/heard"), batch))
    }

    /// Notes `batch`, about to be sent, and that the noting has begun.
    fn note_live_hours(&mut self, now: u64, batch: &[String]) -> io::Result<()> {
        self.live_hours.note(now, batch)?;
        self.keep_hours_from();
        Ok(())
    }

    fn keep_hours_from(&mut self) {
        if self.settings.hours_from.is_none() {
            self.settings.hours_from = self.live_hours.noted().from;
            // If it cannot be kept, it is tried again at the next start.
            let _ = self.settings.save(&self.settings_path);
        }
    }

    /// The wait after another failure to send: twice the last, up to a bound.
    fn heard_waits(&mut self) -> u64 {
        self.heard_wait = if self.heard_wait == 0 { HEARD_FIRST_WAIT_S } else { (self.heard_wait * 2).min(HEARD_LONGEST_WAIT_S) };
        self.heard_wait
    }

    /// Whether the batch `heard_request` last gave may still be posted: sending is on, and
    /// it was not turned off since, which deleted the batch (and turning it on again does not
    /// bring that back).
    pub fn heard_may_send(&self) -> bool {
        self.heard_on() && self.heard_outbox.clears() == self.heard_taken_at
    }

    fn trim_heard(&mut self, now: u64) {
        match self.heard_outbox.trim(now) {
            Ok(n) => self.heard_counts.dropped += n,
            Err(e) => self.heard_note = words::note_unwritten(&e.to_string()),
        }
        self.note_dropped();
    }

    /// Notes what was dropped from the outbox as not sent live.
    fn note_dropped(&mut self) {
        let dropped = self.heard_outbox.take_dropped();
        if !dropped.is_empty() {
            self.live_hours.dropped(&dropped);
        }
    }

    /// The answer to the `heard` request made at `now` for `batch`.
    pub fn heard_done(&mut self, now: u64, batch: &[String], result: Result<Reply, String>) {
        let count = |c: &mut HeardCounts, s: &Settled| {
            c.slots += s.slots;
            c.decodes += s.decodes;
            c.refused += s.refused;
        };
        match self.heard_outbox.finish(batch, result) {
            Ok(settled) => {
                count(&mut self.heard_counts, &settled);
                self.heard_wait = 0;
                self.next_heard_at = now + HEARD_EVERY_S;
                self.heard_note = settled.status.map(|status| words::note_refused(settled.refused as usize, status)).unwrap_or_default();
            }
            Err((settled, kept)) => {
                count(&mut self.heard_counts, &settled);
                let wait = match &kept {
                    Kept::Limited(after, _) => after.unwrap_or(HEARD_EVERY_S).max(HEARD_EVERY_S),
                    Kept::Off | Kept::Failed(_) => self.heard_waits(),
                };
                self.next_heard_at = now + wait;
                let minutes = wait.div_ceil(60);
                self.heard_note = match kept {
                    Kept::Off => words::note_off(minutes),
                    Kept::Limited(_, why) | Kept::Failed(why) => words::note_failed(&why, minutes),
                };
            }
        }
    }

    fn heard_view(&self) -> HeardView {
        let c = &self.heard_counts;
        let r = self.heard.as_ref().map(|(_, r)| (r.missing_decodes(), r.unreadable(), r.out_of_window())).unwrap_or_default();
        let panel = [
            (words::PANEL_SLOTS, c.slots),
            (words::PANEL_DECODES, c.decodes),
            (words::PANEL_WAITING, self.heard_outbox.waiting_slots()),
            (words::PANEL_MISSING, c.missing + r.0),
            (words::PANEL_UNREADABLE, c.unreadable + r.1),
            (words::PANEL_OUT_OF_WINDOW, c.out_of_window + r.2),
            (words::PANEL_REFUSED, c.refused),
            (words::PANEL_DROPPED, c.dropped),
        ];
        HeardView {
            on: self.heard_on(),
            first_run_ticked: self.settings.send_heard != Some(false),
            // It says decodes are being sent: not while they are not.
            notice: self.settings.heard_notice == Some(true) && self.heard_on(),
            words: words::WORDS,
            panel: panel.into_iter().map(|(label, n)| (label.to_string(), n)).collect(),
            note: self.heard_note.clone(),
        }
    }

    /// Whether "Send history" can be used: the first screen passed, and both "Take part in
    /// OSN" and "Send what my radio decodes" on.
    pub fn history_available(&self) -> bool {
        self.heard_on()
    }

    /// The operator pressed "Send history": a run starts, or goes on from the ledger. The
    /// files are first read on the history thread, never before this.
    pub fn history_press(&mut self) -> Result<(), String> {
        if !self.history_available() {
            return Err(history_words::UNAVAILABLE.to_string());
        }
        if !matches!(self.history.phase, Phase::Reading | Phase::Sending) {
            self.history.phase = Phase::Reading;
            self.history.note.clear();
        }
        // The notice to send again is answered by a press while it is shown (outcomes on). If
        // that cannot be kept, it shows again after a restart, which asks nothing new.
        if self.settings.history_notice == Some(true) && self.settings.sends_outcomes() {
            self.settings.history_notice = Some(false);
            let _ = self.settings.save(&self.settings_path);
        }
        Ok(())
    }

    /// The operator pressed "Pause": nothing more is sent until "Send history" is pressed.
    pub fn history_pause(&mut self) {
        if matches!(self.history.phase, Phase::Reading | Phase::Sending) {
            self.history.phase = Phase::Paused;
            self.history.note = history_words::NOTE_PAUSED.to_string();
        }
    }

    /// The operator ticked or unticked the days under callsign `group`.
    pub fn history_tick(&mut self, group: &str, on: bool) -> Result<(), String> {
        let mut ledger = self.history.ledger.clone();
        if on {
            ledger.ticked.insert(group.to_string());
        } else {
            ledger.ticked.remove(group);
        }
        ledger.save(&self.data_dir).map_err(|e| format!("The choice could not be saved: {e}"))?;
        self.history.ledger = ledger;
        Ok(())
    }

    /// The operator confirmed or typed a locator for `call`'s days from `from` to `to`, of
    /// those listed with the answer `given` so far (decision 270). It sends nothing.
    pub fn history_locate(&mut self, call: &str, given: &str, from: &str, to: &str, typed: &str) -> Result<(), String> {
        let grid = history::four_characters(typed).ok_or_else(|| history_words::not_a_locator(typed))?;
        let days: Vec<String> = self
            .history
            .unlocated
            .iter()
            .filter(|(c, day)| c == call && (from..=to).contains(&day.as_str()) && self.history_grid(c, day).unwrap_or_default() == given)
            .map(|(c, day)| format!("{c}/{day}"))
            .collect();
        if days.is_empty() {
            return Err(history_words::NO_SUCH_DAYS.to_string());
        }
        let mut ledger = self.history.ledger.clone();
        ledger.grids.extend(days.into_iter().map(|d| (d, grid.clone())));
        ledger.save(&self.data_dir).map_err(|e| format!("The choice could not be saved: {e}"))?;
        self.history.ledger = ledger;
        Ok(())
    }

    /// The locator the operator gave `call`'s day, which shows none itself.
    pub fn history_grid(&self, call: &str, day: &str) -> Option<String> {
        self.history.ledger.grids.get(&format!("{call}/{day}")).cloned()
    }

    /// Whether `call`'s day, which shows no locator, is still to be sent.
    pub fn history_unlocated(&mut self, call: &str, day: &str, still: bool) {
        let key = (call.to_string(), day.to_string());
        if still {
            self.history.unlocated.insert(key);
        } else {
            self.history.unlocated.remove(&key);
        }
    }

    /// The folder and days the operator chose, or none (`history::trip`). Its files are read only
    /// once "Send history" is pressed, and only those days of them are used.
    fn history_trip(&mut self, trip: Option<Trip>) {
        self.history.folder = trip;
        self.history.unlocated.clear();
    }

    /// A pass to make now, if the button was pressed and none is under way: where to post,
    /// today's station, and where live sending began.
    pub fn history_job(&mut self, now: u64) -> Option<HistoryJob> {
        if self.history.phase != Phase::Reading || self.history.busy {
            return None;
        }
        if !self.history_available() {
            self.history.phase = Phase::Paused;
            self.history.note = history_words::NOTE_SWITCHED_OFF.to_string();
            return None;
        }
        let history_url = url(&self.settings.server, "/v0/heard/history");
        if !crate::http::key_may_go_to(&history_url) {
            self.history.phase = Phase::Paused;
            self.history.note = history_words::NOTE_SERVER_NOT_OSN.to_string();
            return None;
        }
        let key = match &self.install_key {
            Ok(key) => key.clone(),
            Err(why) => {
                self.history.phase = Phase::Paused;
                self.history.note = why.clone();
                return None;
            }
        };
        let station = self.read_from().and_then(|f| self.identity(f)).or_else(|| {
            let mut named: Vec<(&String, &ProgramSettings)> = self.programs.iter().collect();
            named.sort_by_key(|(name, _)| *name);
            named.into_iter().find_map(|(_, p)| p.my_call.clone().zip(p.my_grid.clone()))
        });
        let station = station.or_else(|| self.session.station().map(|(call, grid, ..)| (call, grid)));
        let Some((call, grid)) = station.filter(|(call, grid)| osn_outcome::is_amateur_call(call) && grid.len() >= 4) else {
            self.history.phase = Phase::Paused;
            self.history.note = history_words::NOTE_NO_STATION.to_string();
            return None;
        };
        let grid: String = grid.chars().take(4).collect();
        let HistoryRun { ledger, unlocated, folder, .. } = std::mem::take(&mut self.history);
        self.history = HistoryRun { phase: Phase::Reading, busy: true, ledger, unlocated, folder: folder.clone(), grid: grid.to_ascii_uppercase(), ..HistoryRun::default() };
        // The hours are read together with what waits: a batch is noted before it leaves.
        let mut noted = self.live_hours.noted();
        noted.waiting(&self.heard_outbox.text());
        Some(HistoryJob { url: history_url, key, call, grid, before: self.settings.heard_from.unwrap_or(now), folder, noted, data_dir: self.data_dir.clone() })
    }

    /// The first reading is done.
    pub fn history_scanned(&mut self, scan: &history::Scan) {
        let h = &mut self.history;
        (h.files, h.bytes, h.from, h.groups) = (scan.files, scan.bytes, scan.from.clone(), scan.groups.clone());
        h.left_out = h.folder.as_ref().map(|_| scan.left_out);
        if h.phase == Phase::Reading {
            h.phase = Phase::Sending;
        }
    }

    pub fn history_ticked(&self, group: &str) -> bool {
        self.history.ledger.ticked.contains(group)
    }

    /// The part `key` with this content was answered for before.
    pub fn history_has(&self, key: &str, hash: &str) -> bool {
        self.history.ledger.has(key, hash)
    }

    /// The part `key` was taken before, with this content but for its locator.
    pub fn history_has_length(&self, key: &str, hash: &str) -> bool {
        self.history.ledger.has_length(key, hash)
    }

    /// Whether the run is still on: reading or sending, not paused, and both switches on.
    pub fn history_going(&self) -> bool {
        matches!(self.history.phase, Phase::Reading | Phase::Sending) && self.history_available()
    }

    /// Whether the JTDX instance `name`'s settings say it writes only the decodes that hold
    /// my callsign (WriteDecodedALLTXT=false): its ALL.TXT gives a false picture.
    pub fn jtdx_writes_only_mine(&self, name: &str) -> bool {
        self.programs.get(name).and_then(|s| s.write_decoded) == Some(false)
    }

    /// Whether the next request may go: the run is sending and both switches are on.
    pub fn history_may_send(&self) -> bool {
        self.history.phase == Phase::Sending && self.history_available()
    }

    /// The server's answer for part `key`. A part taken, held already, or refused for what
    /// it holds is listed in the ledger and never sent again; anything else stops the run.
    pub fn history_result(&mut self, key: &str, hash: &str, result: Result<Reply, String>) -> HistoryOutcome {
        let (outcome, kept) = match result {
            Ok(r) if r.ok() => match serde_json::from_str::<serde_json::Value>(&r.body).ok().as_ref().and_then(|v| v["result"].as_str()) {
                Some("have it") => (HistoryOutcome::Held, hash.to_string()),
                None | Some("stored" | "replaced") => (HistoryOutcome::Stored, hash.to_string()),
                // It holds another version: which one is not known here.
                Some(_) => (HistoryOutcome::Held, format!("longer:{hash}")),
            },
            Ok(r) if r.status == 400 || r.status == 413 => (HistoryOutcome::Refused, format!("refused:{hash}")),
            Ok(r) => return self.history_stop(&r.refusal()),
            Err(e) => return self.history_stop(&format!("the server could not be reached ({e})")),
        };
        let mut ledger = self.history.ledger.clone();
        ledger.done.insert(key.to_string(), kept);
        if let Err(e) = ledger.save(&self.data_dir) {
            return self.history_stop(&format!("what was sent could not be noted on this computer ({e})"));
        }
        self.history.ledger = ledger;
        outcome
    }

    /// The server answered for every part of `day` (`<callsign>/<day>`), sent as `lines` with a
    /// trip's among them.
    pub fn history_trip_sent(&mut self, day: &str, lines: &[String]) -> HistoryOutcome {
        self.history.ledger.trip_sent(day, lines);
        match self.history.ledger.save(&self.data_dir) {
            Ok(()) => HistoryOutcome::Stored,
            Err(e) => self.history_stop(&format!("what was sent could not be noted on this computer ({e})")),
        }
    }

    /// The copy of `day` is about to be written, and the day sent.
    fn history_copied(&mut self, day: &str, now: u64) -> io::Result<()> {
        self.history.ledger.copies.insert(day.to_string(), now);
        self.history.ledger.save(&self.data_dir)
    }

    fn forget_old_copies(&mut self, now: u64) {
        if !self.history.busy && history::forget_old_copies(&self.data_dir, &mut self.history.ledger, now) {
            // Not written, the copies are gone all the same: a later sending finds none to add to.
            let _ = self.history.ledger.save(&self.data_dir);
        }
    }

    pub fn history_ledger(&self) -> &Ledger {
        &self.history.ledger
    }

    fn history_stop(&mut self, why: &str) -> HistoryOutcome {
        self.history.phase = Phase::Paused;
        self.history.note = history_words::note_stopped(why);
        HistoryOutcome::Stop
    }

    /// One callsign's day, settled: `outcome` for it as a whole.
    pub fn history_counted(&mut self, outcome: HistoryOutcome, settings: bool) {
        let h = &mut self.history;
        match outcome {
            HistoryOutcome::Stored => {
                h.sent += 1;
                h.settings += u64::from(settings);
            }
            HistoryOutcome::Held => h.held += 1,
            HistoryOutcome::Refused => h.refused += 1,
            HistoryOutcome::Stop => h.skipped += 1,
        }
    }

    /// One callsign's day not sent, as the operator has not given its locator.
    pub fn history_waits(&mut self) {
        self.history.waiting += 1;
    }

    /// The pass ended: `done` when every file was read to its end, with `unreadable` lines.
    pub fn history_end(&mut self, done: bool, unreadable: u64, note: Option<String>) {
        let h = &mut self.history;
        h.busy = false;
        h.unreadable = unreadable;
        if let Some(note) = note {
            h.phase = Phase::Paused;
            h.note = note;
        } else if done && h.phase == Phase::Sending {
            h.phase = Phase::Done;
        }
    }

    /// What the operator should know of a run read to its end.
    pub fn history_remarks(&mut self, remarks: &[String]) {
        if self.history.phase == Phase::Done {
            self.history.note = remarks.join(" ");
        }
    }

    fn history_view(&self) -> HistoryView {
        let h = &self.history;
        let line = match h.phase {
            Phase::Idle => String::new(),
            Phase::Reading if h.files == 0 => history_words::READING.to_string(),
            _ => history_words::progress(&history_words::Counts {
                files: h.files,
                megabytes: h.bytes.div_ceil(1 << 20),
                from: &h.from,
                sent: h.sent,
                held: h.held,
                skipped: h.skipped,
                waiting: h.waiting,
                settings: h.settings,
                refused: h.refused,
                unreadable: h.unreadable,
                left_out: h.left_out,
            }),
        };
        // Listed between runs only, so that no box changes under the operator's hands. A callsign
        // to be ticked is asked about once it is.
        let running = matches!(h.phase, Phase::Reading | Phase::Sending);
        let asked = |call: &str| {
            let call = call.strip_suffix(history_words::FROM_FOLDER).unwrap_or(call);
            !h.groups.iter().any(|g| g.group == call) || h.ledger.ticked.contains(call)
        };
        let mut rows: BTreeMap<(&str, String), Vec<&str>> = BTreeMap::new();
        for (call, day) in h.unlocated.iter().filter(|(call, _)| !running && asked(call)) {
            rows.entry((call, self.history_grid(call, day).unwrap_or_default())).or_default().push(day);
        }
        let locate = rows
            .into_iter()
            .map(|((call, given), days)| {
                let (from, to) = (days[0], days[days.len() - 1]);
                HistoryLocate {
                    call: call.to_string(),
                    label: history_words::locate(call, days.len() as u64, from, to, &given),
                    from: from.to_string(),
                    to: to.to_string(),
                    grid: if given.is_empty() { h.grid.clone() } else { given.clone() },
                    given,
                }
            })
            .collect();
        HistoryView {
            available: self.history_available(),
            phase: match h.phase {
                Phase::Idle => "idle",
                Phase::Reading => "reading",
                Phase::Sending => "sending",
                Phase::Paused => "paused",
                Phase::Done => "done",
            }
            .to_string(),
            line,
            note: h.note.clone(),
            groups: h.groups.iter().map(|g| HistoryGroup { group: g.group.clone(), label: history_words::group(&g.group, g.days, &g.from, &g.to), ticked: h.ledger.ticked.contains(&g.group) }).collect(),
            locate,
            folder: h.folder.as_ref().map_or_else(String::new, |t| history_words::folder_now(&t.dir.display().to_string(), &history::date(t.first), &history::date(t.last))),
            unreadable: h.unreadable,
            refused: h.refused,
            // It says the text of my transmissions is sent: only while it is.
            notice: self.settings.history_notice == Some(true) && self.settings.sends_outcomes() && self.history_available(),
            words: history_words::WORDS,
        }
    }

    /// Where each WSJT-X and JTDX settings file that can be read says the program sends
    /// (`wsjtx_ini::senders`).
    pub fn senders(&mut self, senders: Vec<Sender>) {
        self.senders = senders;
    }

    /// What `senders` was last told.
    pub fn sending(&self) -> &[Sender] {
        &self.senders
    }

    /// The operator pressed OK on the notice for those upgrading from 0.2.x: it is never
    /// shown again.
    pub fn upgrade_notice_seen(&mut self) -> Result<(), String> {
        let s = Settings { upgrade_notice: Some(false), ..self.settings.clone() };
        s.save(&self.settings_path).map_err(|e| format!("The settings could not be saved: {e}"))?;
        self.settings = s;
        Ok(())
    }

    /// Where WSJT-X's own settings file says it sends: told alone, as `senders` with WSJT-X's
    /// entry only.
    pub fn wsjtx_udp(&mut self, wsjtx: Option<(String, u16)>) {
        self.senders.retain(|s| s.name != "WSJT-X");
        if let Some((addr, port)) = wsjtx {
            self.senders.insert(0, Sender { name: "WSJT-X".into(), addr, port });
        }
    }

    fn wsjtx(&self) -> Option<&Sender> {
        self.senders.iter().find(|s| s.name == "WSJT-X")
    }

    /// Whether joining a group takes its port on every address. True on Windows; settable so
    /// that the rule can be tested anywhere.
    pub fn set_joins_every_address(&mut self, on: bool) {
        self.joins_every_address = on;
    }

    /// The address and port to listen on, if any. WSJT-X's own unicast port belongs to
    /// the programs that already use it and is never taken (decision 132). With no address
    /// chosen under "Settings", that is WSJT-X's multicast group when it sends to one,
    /// which is shared and takes nothing from anyone, and otherwise nothing. An address the
    /// operator chose is used. Either way a group is joined only if no settings file that can
    /// be read sends unicast to its port: on Windows joining takes that port on every
    /// address, beside whoever holds it. With no settings file to read, a group is not joined
    /// there on the programs' default port.
    pub fn listen_on(&self) -> Option<(String, u16)> {
        let (addr, port) = self.wanted()?;
        (self.group_clash().is_none() && self.unread_clash().is_none()).then_some((addr, port))
    }

    /// The address and port the settings ask for, before the group rule.
    fn wanted(&self) -> Option<(String, u16)> {
        let s = &self.settings;
        if s.udp_addr.is_empty() {
            return self.wsjtx().filter(|w| w.addr.parse::<IpAddr>().is_ok_and(|ip| ip.is_multicast() && !refused_group(ip))).map(|w| (w.addr.clone(), w.port));
        }
        Some((s.udp_addr.clone(), s.udp_port))
    }

    /// The group wanted, and the program whose settings send unicast to its port, if any.
    fn group_clash(&self) -> Option<(String, &Sender)> {
        let (addr, port) = self.wanted().filter(|(a, _)| multicast(a))?;
        self.senders.iter().find(|s| s.port == port && !multicast(&s.addr)).map(|s| (addr, s))
    }

    /// The group wanted, when no settings file can be read, joining takes every address, and
    /// its port is the programs' default, 2237: there it could take another program's messages
    /// (owner, 2026-12-09: "Refuse the risky one, warn others").
    fn unread_clash(&self) -> Option<(String, u16)> {
        let (addr, port) = self.wanted().filter(|(a, p)| multicast(a) && *p == 2237)?;
        (self.senders.is_empty() && self.joins_every_address).then_some((addr, port))
    }

    /// The listener was started at `now`, or could not be. `Ok` with nothing to listen on
    /// (`listen_on` is `None`) is no UDP at all.
    pub fn listening(&mut self, now: u64, bound: Result<(), BindError>) {
        self.bound = bound;
        self.listening_since = now;
        self.last_heard = None;
    }

    /// One datagram from the UDP socket. While lines of ALL.TXT are being read here, the
    /// files are the authority for every fact the rules use, and a
    /// datagram gives only that WSJT-X is alive, the station picked, and my station while
    /// the settings file has not given it (owner, 2026-12-09).
    pub fn datagram(&mut self, now: u64, bytes: &[u8]) {
        self.forget_expired(now);
        match osn_wsjtx::parse(bytes) {
            Ok(Message::Decode(_)) => {
                self.last_heard = Some(now);
                self.last_udp_decode = Some(now);
            }
            Ok(_) => self.last_heard = Some(now),
            Err(_) => {}
        }
        if self.files_live(now) {
            self.session.note_picked(bytes);
        } else {
            self.session.feed(now, bytes);
        }
        if let Some(heard) = self.heard_reader(now) {
            heard.feed(now, bytes);
        }
    }

    /// What the settings file of the instance named `name` ("WSJT-X", "JTDX", "WSJT-X -
    /// xxx") says, or that it cannot be read.
    pub fn program_settings(&mut self, name: &str, settings: Option<ProgramSettings>) {
        match settings {
            Some(s) => self.programs.insert(name.to_string(), s),
            None => self.programs.remove(name),
        };
    }

    /// The floor for reading WSJT-X's and JTDX's files: the moment the first screen was
    /// passed, stored the first time it is asked for. `None` before that: nothing is read.
    pub fn files_floor(&mut self, now: u64) -> Option<u64> {
        if !self.settings.first_run_seen {
            return None;
        }
        if self.settings.files_from.is_none() {
            self.settings.files_from = Some(now);
            // If it cannot be kept, the next start stores its own moment.
            let _ = self.settings.save(&self.settings_path);
        }
        self.settings.files_from
    }

    /// Where the program keeps its own files: the outbox, and where each file was read up to.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// What `Reader::poll` read. Only one instance's files are used at a time: the one read
    /// last, kept while lines keep coming from it.
    pub fn files_read(&mut self, now: u64, polled: Vec<(FileState, Vec<Event>)>) {
        self.files = polled.iter().map(|(state, _)| state.clone()).collect();
        let quiet = |f: &FileState| f.last_read.is_none_or(|t| now >= t + QUIET_S);
        if self.chosen.as_ref().is_none_or(|name| self.files.iter().find(|f| f.name == *name).is_none_or(quiet)) {
            let latest = self.files.iter().filter(|f| f.last_read.is_some()).max_by_key(|f| f.last_read);
            self.chosen = latest.map(|f| f.name.clone()).or(self.chosen.take());
        }
        // The files do not say whose station wrote them: the instance's settings do. Only while
        // its files grow here: an old folder's settings must not name a station heard over UDP.
        if let Some((call, grid)) = self.read_from().filter(|_| self.files_live(now)).and_then(|f| self.identity(f)) {
            self.session.set_my_station(&call, &grid);
        }
        self.forget_expired(now);
        let Some(name) = self.read_from().map(|f| f.name.clone()) else { return };
        let mut lines = Vec::new();
        for (_, events) in polled.into_iter().filter(|(state, _)| state.name == name) {
            for event in events {
                match event {
                    Event::Line(line) => {
                        self.session.feed_line(&line);
                        lines.push(line);
                    }
                    Event::Logged(qso) => self.session.feed_logged(&qso),
                }
            }
        }
        if let Some(heard) = self.heard_reader(now).filter(|_| !lines.is_empty()) {
            for line in &lines {
                heard.feed_line(line);
            }
        }
    }

    /// Reads WSJT-X's and JTDX's files in `found` with `reader` and takes what was read.
    /// The shell does the same without holding the core: `follow_files`.
    pub fn poll_files(&mut self, reader: &mut Reader, now: u64, found: &[(Program, PathBuf)]) {
        if let Some(floor) = self.files_floor(now) {
            let polled = reader.poll(now, found, floor);
            self.files_read(now, polled);
        }
    }

    /// The instance whose files are used, or, while none has given a line, the one that
    /// last showed any sign of life; among equals, one whose settings give a station, then
    /// WSJT-X.
    fn read_from(&self) -> Option<&FileState> {
        let chosen = self.chosen.as_ref().and_then(|name| self.files.iter().find(|f| f.name == *name));
        chosen.or_else(|| self.files.iter().rev().max_by_key(|f| (f.last_unreadable.max(f.last_held), self.identity(f).is_some(), f.program == Program::Wsjtx)))
    }

    /// My callsign and locator, as the instance's settings file gives them.
    fn identity(&self, f: &FileState) -> Option<(String, String)> {
        match self.programs.get(&f.name) {
            Some(ProgramSettings { my_call: Some(call), my_grid: Some(grid), .. }) => Some((call.clone(), grid.clone())),
            _ => None,
        }
    }

    /// Whether the files are the authority: a line of ALL.TXT was read in the last
    /// `QUIET_S`. Otherwise UDP feeds the rules, as when the files are absent. While the
    /// settings file gives no station, UDP's Status still gives it (`Session::note_picked`).
    fn files_live(&self, now: u64) -> bool {
        self.read_from().is_some_and(|f| f.last_read.is_some_and(|t| now < t + QUIET_S))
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
        if let Err(e) = self.outbox.add(&records, self.settings.sends_outcomes()) {
            self.upload_note = format!("A record could not be written to the outbox: {e}");
        }
        if !records.is_empty() {
            self.trim_outbox(now);
        }
        let batches = self.heard_reader(now).map(|heard| heard.tick(now)).unwrap_or_default();
        if let Err(e) = self.heard_outbox.add(&batches) {
            self.heard_note = words::note_unwritten(&e.to_string());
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
        let (show, sending) = (self.settings.shows_scores(), self.settings.sends_outcomes());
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
        if !self.settings.first_run_seen || !self.settings.sends_outcomes() || now < self.next_upload_at {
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
        if !self.settings.sends_outcomes() {
            return Err("Station details are sent only while \"Take part in OSN\" and \"Send contact outcomes\" are on.".into());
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

    /// What the operator is told about where WSJT-X is heard: its files, when they are read
    /// here, and UDP beside or instead of them, with what the port rules need said. Never
    /// empty.
    fn listener_status(&self, now: u64) -> ListenerStatus {
        let mut status = self.source_status(now);
        if let (Some((addr, port)), Ok(())) = (self.listen_on(), &self.bound) {
            let own_port = |p: u16| if self.senders.is_empty() { p == 2237 } else { self.senders.iter().any(|s| s.port == p && !multicast(&s.addr)) };
            if !multicast(&addr) && own_port(port) {
                status.text.push_str(&format!(" Other programs cannot listen on port {port} while the Companion does. Leave the address empty to keep it free."));
            }
            if multicast(&addr) && self.senders.is_empty() && self.joins_every_address {
                status.text.push_str(&format!(" The Companion cannot read WSJT-X's or JTDX's settings here, so it cannot confirm that nothing sends unicast to port {port}. On Windows, joining the group listens on that port at every address."));
            }
        }
        status
    }

    /// Why a group is not joined, if one is wanted on a port a program sends unicast to, or on
    /// the default port with no settings file to read.
    fn clash_note(&self) -> String {
        match (self.group_clash(), self.unread_clash()) {
            (Some((group, s)), _) => format!(" {n} sends to {a} port {p}, not to the group {group}, so the group is not joined: on {n}'s own port that could take its messages from another program.", n = s.name, a = s.addr, p = s.port),
            (None, Some((g, p))) => format!(" The Companion cannot read WSJT-X's or JTDX's settings here, so it does not join group {g} on port {p}: on this system that could take another program's messages. Use another port, or let it read WSJT-X's settings."),
            (None, None) => String::new(),
        }
    }

    /// The status before the port notes.
    fn source_status(&self, now: u64) -> ListenerStatus {
        let udp = self.udp_status(now);
        let Some(f) = self.read_from() else { return udp };
        let p = f.name.as_str();
        let heard = self.last_heard.is_some_and(|t| now < t + QUIET_S);
        let recent = |t: Option<u64>| t.is_some_and(|t| now < t + QUIET_S);
        let growing = recent(f.last_read);
        let expected = f.last_read.is_some() || recent(self.last_udp_decode);
        // UDP's own words, when UDP is heard: it feeds the rules while the files cannot.
        let with_udp = |text: String| if udp.ok && udp.text.starts_with("Hearing") { format!("{} {text}", udp.text) } else { text };
        let unreadable = recent(f.last_unreadable) && now >= f.last_read.unwrap_or(f.since) + QUIET_S;
        let held = f.program == Program::Jtdx && recent(f.last_held) && f.last_read.is_none_or(|t| f.last_held.is_some_and(|h| h > t));
        let (ok, mut text) = if self.identity(f).is_none() && self.session.station().is_none() {
            (false, format!("{p}'s settings file gives no callsign and grid, so no records can be made. Set My Call and My Grid in {p}."))
        } else if let (Some(other), Some((call, ..))) = (self.session.other_call(), self.session.station()) {
            (false, format!("{p} is transmitting as {other}, but gives your callsign as {call}, so no records are made. Set My Call in {p}."))
        } else if unreadable {
            (false, with_udp(format!("{p}'s ALL.TXT is growing, but the Companion cannot read its lines. Is this a new version of {p}?")))
        } else if held {
            (false, with_udp(format!("{p}'s band is not known yet; it will be after your next transmission or band change. Check that JTDX is connected to your radio (CAT).")))
        } else if !growing && !expected && !heard && now >= f.since + NOTHING_S {
            (false, format!("Nothing from {p} yet. Is it running?"))
        } else if !growing && expected {
            if udp.ok && udp.text.starts_with("Hearing") {
                (true, format!("{} {p}'s ALL.TXT is not growing. Is writing ALL.TXT on in {p}?", udp.text))
            } else {
                (false, format!("{p}'s ALL.TXT has not grown for a minute. Is {p} running, and is writing ALL.TXT on?"))
            }
        } else {
            let mut text = if growing { format!("Hearing {p}. Reading {p}'s files.") } else { format!("Reading {p}'s files. Nothing new from {p} yet.") };
            match (self.listen_on(), &self.bound) {
                (Some((addr, port)), Ok(())) if heard => text.push_str(&format!(" Also hearing WSJT-X on {}.", place(&addr, port))),
                (Some(_), Err(_)) => text.push_str(&format!(" {}", udp.text)),
                _ => text.push_str(&self.clash_note()),
            }
            (true, text)
        };
        if f.program == Program::Jtdx && self.programs.get(&f.name).and_then(|s| s.write_decoded) == Some(false) {
            text.push_str(" JTDX writes only decodes with your call. Turn on Settings → Reporting → decoded messages for complete records.");
        }
        let others: Vec<&str> = self.files.iter().filter(|o| o.name != f.name && recent(o.last_read)).map(|o| o.name.as_str()).collect();
        if !others.is_empty() {
            text.push_str(&format!(" {} writing too; only {p}'s files are used.", match others.as_slice() {
                [one] => format!("{one} is"),
                many => format!("{} are", many.join(" and ")),
            }));
        }
        ListenerStatus { ok, text }
    }

    /// What the operator is told about UDP alone.
    fn udp_status(&self, now: u64) -> ListenerStatus {
        let heard = self.last_heard.is_some_and(|t| now < t + QUIET_S);
        let refused = |a: &str| a.parse::<IpAddr>().is_ok_and(refused_group).then(|| format!(" WSJT-X will not send to {a}: it refuses multicast groups such as 239.0.0.x. Use 224.0.0.73 or 224.0.0.1 instead."));
        let wsjtx_refused = self.wsjtx().and_then(|w| refused(&w.addr)).unwrap_or_default();
        let Some((addr, port)) = self.listen_on() else {
            // An address the operator entered and that is refused here (on Windows, for want of
            // a settings file) is still named if WSJT-X will not send to it.
            let own = &self.settings.udp_addr;
            let own_refused = if own.is_empty() || self.wsjtx().is_some_and(|w| &w.addr == own) { String::new() } else { refused(own).unwrap_or_default() };
            let clash = self.clash_note();
            let text = format!("{}Not listening to WSJT-X's UDP port, so it stays free for other programs.{wsjtx_refused}{own_refused}{clash} {LISTEN_TOO}", if heard { "Hearing WSJT-X. " } else { "" });
            return ListenerStatus { ok: heard, text };
        };
        let group = addr.parse::<IpAddr>().is_ok_and(|ip| ip.is_multicast());
        let place = place(&addr, port);
        match &self.bound {
            Err(BindError::Taken(holder)) => {
                let who = holder.as_deref().unwrap_or("another program");
                let text = format!("Port {port} is in use by {who}, so it is not listened to. Choose another port under \"Settings\", or clear the address there to leave WSJT-X's port to other programs.");
                return ListenerStatus { ok: false, text };
            }
            Err(BindError::Failed(e)) => {
                return ListenerStatus { ok: false, text: format!("Could not listen on {place}: {e}. Check the address and port under \"Settings\".") };
            }
            Ok(()) => {}
        }
        if heard {
            return ListenerStatus { ok: true, text: format!("Hearing WSJT-X on {place}.") };
        }
        let mut notes = refused(&addr).unwrap_or_default();
        match self.wsjtx() {
            Some(w) if refused(&w.addr).is_some() => notes.push_str(&wsjtx_refused),
            Some(w) if (w.addr.as_str(), w.port) != (addr.as_str(), port) => notes.push_str(&format!(" WSJT-X itself is set to send to {} port {}.", w.addr, w.port)),
            _ => {}
        }
        match (self.last_heard, group) {
            (None, true) if now < self.listening_since + QUIET_S => ListenerStatus { ok: true, text: format!("Also listening to WSJT-X's {place}. Nothing from WSJT-X yet.{notes}") },
            (None, false) if now < self.listening_since + QUIET_S => ListenerStatus { ok: true, text: format!("Listening on {place}, as set under \"Settings\". Nothing from WSJT-X yet.{notes}") },
            (_, true) => ListenerStatus { ok: false, text: format!("Nothing has arrived from WSJT-X on {place} for a minute. Is WSJT-X running, and set to send to that group under Settings → Reporting → UDP Server?{notes}") },
            (_, false) => ListenerStatus { ok: false, text: format!("Nothing has arrived on {place} for a minute. Is WSJT-X, or the program that forwards to this port, running?{notes}") },
        }
    }

    /// The score the operator may see for `call` at `now`, if one is held and still good.
    fn shown_score(&self, call: &str, now: u64) -> Option<f32> {
        self.visible.get(call).copied().filter(|_| self.good_until.get(call).is_some_and(|&until| now <= until))
    }

    pub fn view(&self, now: u64) -> View {
        // The clock is behind the moment the first screen was passed: every line is stamped
        // before it, so nothing is read. Two minutes' margin, so that an ordinary correction of
        // the clock does not flash it. Said, never acted on: the moment stays as it is. Not
        // while UDP is what is read: the moment never holds datagrams back (`datagram`), and
        // if they stop, the listener line says so.
        let udp_read = !self.files_live(now) && self.last_heard.is_some();
        let ahead = self.settings.files_from.filter(|&from| self.settings.first_run_seen && from > now + 120 && !udp_read);
        View {
            settings: self.settings.clone(),
            antenna_kinds: ANTENNA_KINDS,
            listener: match ahead {
                Some(from) => ListenerStatus { ok: false, text: clock_behind(from) },
                None => self.listener_status(now),
            },
            station: self.session.station().map(|(call, grid, band, mode)| StationView { call, grid, band: band.to_string(), mode }),
            rows: self.session.recent_calls(now).into_iter().map(|call| Row { p: self.shown_score(&call, now), call }).collect(),
            attribution: self.attribution.clone(),
            score_note: self.session.station().and_then(|(call, ..)| callsign_note(&call)).filter(|_| self.settings.shows_scores() || self.settings.sends_outcomes()).unwrap_or_else(|| self.score_note.clone()),
            outbox: crate::outbox::on_screen(&self.outbox.text()),
            upload_note: match self.dropped {
                0 => self.upload_note.clone(),
                n => format!("{n} waiting record(s) were dropped: the outbox keeps at most {}, none older than six days. {}", crate::outbox::MAX_RECORDS, self.upload_note).trim_end().to_string(),
            },
            last_sent: self.last_sent,
            update: self.update.clone(),
            upgrade_notice: self.settings.upgrade_notice == Some(true),
            not_reading: ahead.is_some(),
            heard: self.heard_view(),
            history: self.history_view(),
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

fn multicast(addr: &str) -> bool {
    addr.parse::<IpAddr>().is_ok_and(|ip| ip.is_multicast())
}

/// Where UDP is listened to, in words.
fn place(addr: &str, port: u16) -> String {
    if addr.parse::<IpAddr>().is_ok_and(|ip| ip.is_multicast()) {
        format!("multicast group {addr} port {port}")
    } else {
        format!("{addr} port {port}")
    }
}

/// A group WSJT-X refuses to send to, as one a network card cannot tell apart from
/// another: 224.128.0.x, and 225-239.0.0.x and 225-239.128.0.x. 224.0.0.x is allowed.
fn refused_group(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => {
            let [a, b, c, _] = a.octets();
            (224..=239).contains(&a) && (b == 0 || b == 128) && c == 0 && !(a == 224 && b == 0)
        }
        IpAddr::V6(_) => false,
    }
}

/// What the listener line says while this computer's clock is behind `from`, the moment the
/// first screen was passed (option A, the owner, 2026-12-20).
fn clock_behind(from: u64) -> String {
    let (date, minute) = (history::date(from / 86_400), from % 86_400 / 60);
    format!("When the Companion first started reading, this computer's clock said {date} {:02}:{:02} UTC. The Companion reads nothing WSJT-X or JTDX wrote before that moment, so nothing is read or sent until then.", minute / 60, minute % 60)
}

/// Why nothing is asked or sent under `call`, if the server would refuse it (decision 121).
/// An empty callsign is WSJT-X not having said yet, which is told elsewhere.
fn callsign_note(call: &str) -> Option<String> {
    (!call.is_empty() && !osn_outcome::is_amateur_call(call)).then(|| {
        format!("WSJT-X gives your callsign as {call}, which is not shaped as an amateur callsign, so nothing is asked of the server. Set My Call under Settings → General in WSJT-X.")
    })
}

/// Reads WSJT-X's and JTDX's files in `found` with `reader`, holding the core only to ask
/// for the floor and to hand it what was read: never while a file is read (review M7).
pub fn follow_files(core: &Mutex<Core>, reader: &mut Reader, now: u64, found: &[(Program, PathBuf)]) {
    let Some(floor) = core.lock().unwrap().files_floor(now) else { return };
    let polled = reader.poll(now, found, floor);
    core.lock().unwrap().files_read(now, polled);
}

/// Makes whatever requests are due. The lock is not held while a request is on its way.
pub fn network_pass(core: &Mutex<Core>, http: &dyn Http, now: u64) {
    let request = core.lock().unwrap().score_request(now);
    if let Some((url, body)) = request {
        let result = http.post_json(&url, &body);
        core.lock().unwrap().score_done(now, result.map_err(|e| e.why));
    }
    let request = core.lock().unwrap().upload_request(now);
    if let Some((url, batch)) = request {
        let result = http.post_json(&url, &crate::outbox::body(&batch));
        core.lock().unwrap().upload_done(now, &batch, result.map_err(|e| e.why));
    }
}

/// Sends the `heard` batches due, if any. Called on a thread of its own, so that scores and
/// outcomes never wait on it. The lock is not held while the request is on its way.
pub fn heard_pass(core: &Mutex<Core>, http: &dyn Http, now: u64) {
    let request = core.lock().unwrap().heard_request(now);
    if let Some(request) = request {
        heard_send(core, http, now, request);
    }
}

/// Posts the batch `heard_request` gave, unless sending was turned off since: "off" may be
/// pressed while the lock is not held. Checked under the lock right before the post.
pub fn heard_send(core: &Mutex<Core>, http: &dyn Http, now: u64, (url, batch): (String, Vec<String>)) {
    {
        let mut core = core.lock().unwrap();
        if !core.heard_may_send() {
            return core.live_hours.never_left();
        }
    }
    let result = http.post_json(&url, &crate::heard_outbox::body(&batch));
    let mut core = core.lock().unwrap();
    let never_left = matches!(&result, Err(e) if e.never_left);
    // Off, held back for a limit, refused or sent elsewhere. After anything else it may have been taken.
    let refused = matches!(&result, Ok(r) if matches!(r.status, 300..=499 | 503));
    core.heard_done(now, &batch, result.map_err(|e| e.why));
    if never_left {
        core.live_hours.never_left();
    } else if refused {
        // A 429 may hold back a part: what no longer waits was taken.
        let waiting = core.heard_outbox.text();
        let gone: Vec<String> = batch.into_iter().filter(|b| !waiting.lines().any(|l| l == b)).collect();
        core.live_hours.not_taken(&gone);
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
        Err(e) => not_sent(&format!("The server could not be reached ({}).", e.why), false),
    }
}

/// Deletes the copies of days sent from a folder that were last sent `history::KEEP_COPY_S` ago.
/// Such a day is then left as the server holds it.
pub fn forget_old_copies(core: &Mutex<Core>, now: u64) {
    core.lock().unwrap().forget_old_copies(now);
}

/// The operator chose a folder, with the first and last UTC day of the trip (decision 273), or
/// none.
pub fn history_folder(core: &Mutex<Core>, typed: &str, first: &str, last: &str) -> Result<(), String> {
    // Looked at before the core is held: a network path that is gone can take long to say so.
    let trip = history::trip(typed, first, last)?;
    core.lock().unwrap().history_trip(trip);
    Ok(())
}

/// One pass of the history thread (decisions 165 and 167 e). Does nothing unless "Send
/// history" was pressed; then reads the files in `found`, sends every day not yet answered for,
/// one request each `history::PACE_S` seconds (`wait` is how it waits), and stops at once
/// when paused or switched off, the reading of the files included. A JTDX whose settings say
/// it writes only the decodes that hold my callsign is not read, as live sends nothing from
/// it. The files in the folder the operator chose, if any, are read beside them, for the days
/// of the trip (decision 273). A day whose locator would come from the settings waits for the
/// operator's (decision 270). The core is never held while a file is read or a request is on
/// its way.
pub fn history_pass(core: &Mutex<Core>, http: &dyn Http, now: u64, found: &dyn Fn() -> Vec<(Program, PathBuf)>, wait: &mut dyn FnMut(u64)) {
    let Some(job) = core.lock().unwrap().history_job(now) else { return };
    let end = |done: bool, unreadable: u64, note: Option<String>| core.lock().unwrap().history_end(done, unreadable, note);
    let go = || core.lock().unwrap().history_going();
    // A pause or a switch turned off while reading: the note is already set.
    let failed = |e: io::Error, unreadable: u64| end(false, unreadable, (e.kind() != io::ErrorKind::Interrupted).then(|| history_words::note_unreadable_file(&e.to_string())));
    let found: Vec<(Program, PathBuf)> =
        found().into_iter().filter(|(p, dir)| !(*p == Program::Jtdx && core.lock().unwrap().jtdx_writes_only_mine(&crate::files::instance(dir)))).collect();
    let files = history::all_txt_files(&found);
    let trip_files = job.folder.as_ref().map(|t| history::all_txt_files(&history::chosen_folders(&t.dir))).unwrap_or_default();
    if let Some(t) = job.folder.as_ref().filter(|_| trip_files.is_empty()) {
        let path = t.dir.display().to_string();
        return end(false, 0, Some(if t.dir.is_dir() { history_words::no_files_in(&path) } else { history_words::no_folder(&path) }));
    }
    if files.is_empty() && trip_files.is_empty() {
        return end(false, 0, Some(history_words::NOTE_NO_FILES.to_string()));
    }
    let mut sift = job.folder.as_ref().map(|t| history::Sift::new(t, job.before, job.noted.clone(), now));
    let scan = match history::scan(&files, sift.as_mut().map(|s| (&trip_files[..], s)), &job.call, job.before, &go) {
        Ok(scan) => scan,
        Err(e) => return failed(e, 0),
    };
    core.lock().unwrap().history_scanned(&scan);
    let opened = history::Days::open(&files, &job.call, job.before, now)
        .and_then(|usual| Ok((usual, sift.as_ref().map(|s| history::Days::of_trip(&trip_files, s, &job.call, now)).transpose()?)));
    let (mut days, mut trip_days) = match opened {
        Ok(days) => days,
        Err(e) => return failed(e, 0),
    };
    let today = osn_wsjtx::Today { call: &job.call, grid: &job.grid };
    let mut sent_one = false;
    // JTDX lines left out as written with "decoded messages" off, counted with those not used.
    let mut left_out = 0;
    // Days of the trip not sent, as the server holds a version that cannot be added to.
    let mut left_as_held = 0;
    // The next day of each, read and not yet sent; `true` once its files are at their end.
    let (mut usual_next, mut usual_end) = (None, false);
    let (mut trip_next, mut trip_end) = (None, trip_days.is_none());
    loop {
        let unreadable = |days: &history::Days, trip: &Option<history::Days>, left_out: u64| days.unreadable() + trip.as_ref().map_or(0, history::Days::unreadable) + left_out;
        if usual_next.is_none() && !usual_end {
            match days.next_day(&go) {
                Ok(day) => (usual_end, usual_next) = (day.is_none(), day),
                Err(e) => return failed(e, unreadable(&days, &trip_days, left_out)),
            }
        }
        if let Some(of_trip) = trip_days.as_mut().filter(|_| trip_next.is_none() && !trip_end) {
            match of_trip.next_day(&go) {
                Ok(day) => (trip_end, trip_next) = (day.is_none(), day.map(|d| (d, of_trip.left.clone()))),
                Err(e) => return failed(e, unreadable(&days, &trip_days, left_out)),
            }
        }
        let Some(at) = usual_next.iter().map(|d| d.day).chain(trip_next.iter().map(|(d, _)| d.day)).min() else { break };
        let usual_day = usual_next.take_if(|d| d.day == at);
        let trip_day = trip_next.take_if(|(d, _)| d.day == at);
        // The day's shares by callsign: the usual files', and the trip's (`true`).
        let make = |tx_text: bool| {
            let mut calls: BTreeMap<String, Vec<(osn_wsjtx::DayPart, bool)>> = BTreeMap::new();
            for part in usual_day.iter().flat_map(|d| history::day_parts(d, &scan.usual, today, APP, job.before, tx_text)) {
                calls.entry(part.call.clone()).or_default().push((part, false));
            }
            if let Some((day, heard)) = &trip_day {
                for mut part in history::day_parts(day, &scan.trip, today, APP, now, tx_text) {
                    history::without_false_silence(&mut part.batches, heard);
                    calls.entry(part.call.clone()).or_default().push((part, true));
                }
            }
            calls.into_iter().collect::<Vec<_>>()
        };
        // Decision 212 (answer 3): my transmissions' text only while outcomes are sent, asked
        // again before every request: turned off, the rest of the day is made again without it.
        let mut tx_text = core.lock().unwrap().settings().sends_outcomes();
        let mut calls = make(tx_text);
        let mut next = 0;
        // The first time a callsign's day is taken: its shares are counted once.
        let mut counted = 0;
        'calls: while let Some((call, shares)) = calls.get(next) {
            next += 1;
            let first_time = next > counted;
            counted = counted.max(next);
            let date = history::date(at);
            let day_key = format!("{call}/{date}");
            let key_of = |piece: &history::Piece| format!("{day_key}.{}of{}", piece.part, piece.of);
            let kept = KeptDay::open(&job.data_dir, call, &date);
            let was_trip = !kept.lines.is_empty() || kept.damaged || core.lock().unwrap().history_ledger().trips.contains_key(&day_key);
            let count = |outcome| {
                if first_time {
                    core.lock().unwrap().history_counted(outcome, false);
                }
            };
            // The batches ready to go, the usual files' and the trip's; the days whose locator
            // came from the operator or the settings, as listed.
            let (mut usual, mut of_trip) = (Vec::new(), Vec::new());
            let mut located: Vec<String> = Vec::new();
            for (part, from_trip) in shares {
                let skipped = part.other_call && !core.lock().unwrap().history_ticked(&part.group);
                // A day not ticked is made only to know whether to ask for its locator.
                if skipped && (!part.settings || part.batches.is_empty()) {
                    count(HistoryOutcome::Stop);
                    continue;
                }
                if !skipped && first_time {
                    left_out += part.mine_only;
                }
                if part.batches.is_empty() {
                    continue;
                }
                // What the day is listed under: today's callsign for a day with no transmission.
                let listed = format!("{}{}", if part.other_call { &part.group } else { &part.call }, if *from_trip { history_words::FROM_FOLDER } else { "" });
                let given = if part.settings { core.lock().unwrap().history_grid(&listed, &part.date) } else { None };
                let mut batches = part.batches.clone();
                if let Some(grid) = &given {
                    batches.iter_mut().for_each(|b| b.batch.me = grid.clone());
                }
                if part.settings {
                    // Sent before, whichever locator it went with.
                    let still = if was_trip {
                        !kept.not_held(&batches).is_empty()
                    } else if *from_trip {
                        true
                    } else {
                        let Some(pieces) = history::pack(&history::json_lines(&batches), history::MAX_PART_GZ) else {
                            count(if skipped { HistoryOutcome::Stop } else { HistoryOutcome::Refused });
                            continue;
                        };
                        let core = core.lock().unwrap();
                        !pieces.iter().all(|p| core.history_has(&key_of(p), &p.hash) || core.history_has_length(&key_of(p), &p.hash))
                    };
                    core.lock().unwrap().history_unlocated(&listed, &part.date, still);
                    if still && given.is_none() && !skipped {
                        if first_time {
                            core.lock().unwrap().history_waits();
                        }
                        continue;
                    }
                    located.push(listed);
                }
                if skipped {
                    count(HistoryOutcome::Stop);
                    continue;
                }
                if *from_trip { of_trip.extend(batches) } else { usual.extend(batches) }
            }
            if usual.is_empty() && of_trip.is_empty() {
                continue;
            }
            let settings = !located.is_empty();
            // The version of the day to send. With no line of a trip in it, now or before, it is
            // the usual files' as ever. Otherwise the server may keep it over what it holds, so
            // it must hold all of that: it is what was sent, with lines added.
            let mut trip = was_trip || !of_trip.is_empty();
            let mut lines = history::json_lines(&usual);
            if trip {
                let mut leave = kept.damaged || was_trip && kept.lines.is_empty();
                if !kept.lines.is_empty() {
                    let added = [kept.not_held(&usual), kept.not_held(&of_trip)].concat();
                    if added.is_empty() && core.lock().unwrap().history_ledger().has_trip(&day_key, &kept.lines) {
                        count(HistoryOutcome::Held);
                        continue;
                    }
                    // What was sent with the text of my transmissions is not sent again while
                    // "Send contact outcomes" is off.
                    leave = !tx_text && kept.holds_text();
                    lines = [kept.lines.clone(), history::json_lines(&added)].concat();
                } else if !leave {
                    let pieces = history::pack(&lines, history::MAX_PART_GZ).unwrap_or_default();
                    let core = core.lock().unwrap();
                    if core.history_ledger().holds_only(&day_key, &pieces, settings) {
                        lines.extend(history::json_lines(&of_trip));
                    } else if !pieces.is_empty() && !pieces.iter().all(|p| core.history_has(&key_of(p), &p.hash)) {
                        // Held in a version not known here: the usual files' goes first, as it
                        // would without the folder, and the trip's lines after it.
                        trip = false;
                    } else {
                        leave = true;
                    }
                }
                if leave {
                    left_as_held += u64::from(!of_trip.is_empty());
                    continue;
                }
            }
            let packed = if trip {
                let core = core.lock().unwrap();
                history::pack_unless(&lines, history::MAX_PART_GZ, &|p| core.history_ledger().split_so(&day_key, p))
            } else {
                history::pack(&lines, history::MAX_PART_GZ)
            };
            let Some(pieces) = packed else {
                count(HistoryOutcome::Refused);
                continue;
            };
            let mut outcome = HistoryOutcome::Held;
            let mut noted = !trip;
            for piece in pieces {
                let key = key_of(&piece);
                let sent_before = {
                    let core = core.lock().unwrap();
                    core.history_has(&key, &piece.hash) || !trip && settings && core.history_has_length(&key, &piece.hash)
                };
                if sent_before {
                    continue;
                }
                if sent_one {
                    wait(history::PACE_S);
                }
                if !core.lock().unwrap().history_may_send() {
                    return end(false, unreadable(&days, &trip_days, left_out), None);
                }
                if tx_text && !core.lock().unwrap().settings().sends_outcomes() {
                    // The same parts in the same order, without what was sent: this one again.
                    tx_text = false;
                    calls = make(false);
                    next -= 1;
                    continue 'calls;
                }
                if !noted {
                    // Before it goes: if the reply is lost, the server may hold it.
                    let copied = core.lock().unwrap().history_copied(&day_key, now);
                    if let Err(e) = copied.and_then(|()| kept.save(&lines)) {
                        return end(false, unreadable(&days, &trip_days, left_out), Some(history_words::note_stopped(&history_words::day_not_kept(&e.to_string()))));
                    }
                    noted = true;
                }
                sent_one = true;
                let url = format!("{}?part={}&of={}&fmt={}", job.url, piece.part, piece.of, history::FORMAT);
                let result = http.post_gzip(&url, &job.key, &piece.gz);
                // Bound first: a guard in the match itself would still be held in `end`.
                let answered = core.lock().unwrap().history_result(&key, &piece.hash, result);
                match answered {
                    HistoryOutcome::Stop => return end(false, unreadable(&days, &trip_days, left_out), None),
                    HistoryOutcome::Refused => outcome = HistoryOutcome::Refused,
                    HistoryOutcome::Stored if outcome == HistoryOutcome::Held => outcome = HistoryOutcome::Stored,
                    _ => {}
                }
            }
            if trip && core.lock().unwrap().history_trip_sent(&day_key, &lines) == HistoryOutcome::Stop {
                return end(false, unreadable(&days, &trip_days, left_out), None);
            }
            if !trip && !of_trip.is_empty() {
                // The usual files' are there now: the day again, with the trip's lines.
                next -= 1;
                continue;
            }
            let mut core = core.lock().unwrap();
            for listed in located {
                core.history_unlocated(&listed, &date, false);
            }
            core.history_counted(outcome, settings);
        }
    }
    let unreadable = days.unreadable() + trip_days.as_ref().map_or(0, history::Days::unreadable) + left_out;
    let mut core = core.lock().unwrap();
    core.history_end(true, unreadable, None);
    let not_live = history::days_not_live(&scan.hours_after, &job.noted, now).into_iter().filter(|day| {
        let date = format!("/{}", history::date(*day));
        !core.history_ledger().trips.keys().any(|k| k.ends_with(&date))
    });
    let not_live = not_live.count() as u64;
    let remarks = [
        scan.unsure.then(|| history_words::NOTE_HOURS_LOST.to_string()),
        (left_as_held > 0).then(|| history_words::note_left_as_held(left_as_held)),
        (not_live > 0).then(|| history_words::note_not_sent_live(not_live)),
    ];
    core.history_remarks(&remarks.into_iter().flatten().collect::<Vec<_>>());
}
