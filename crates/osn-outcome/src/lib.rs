//! What counts as a contact attempt for Gate 0 of the Open Spotting Network.
//!
//! One implementation, used by every client, so that all of them measure the same thing.
//! The rules are decisions 16, 20 and 21 in `docs/decisions.md`. Nothing here touches a
//! radio, a network, a file or a clock: a client reports what happened and when, and
//! collects finished records from [`Tracker::tick`]. Times are seconds since 1970.

use std::collections::HashMap;

use serde::Serialize;

pub mod heard;

/// A call record is sent only if a score reply arrived this long before it (decision 59).
pub const REPLY_FRESH_S: u64 = 180;
/// A contact must end within this long of the first transmission to succeed.
pub const SUCCESS_S: u64 = 600;
/// How long after that a late log entry is still waited for. An operator who confirms
/// each log entry by hand may do so after the ten minutes are up; the contact's own
/// time decides, not the moment it was written down.
pub const LOG_GRACE_S: u64 = 300;
/// The same station on the same band and mode may be a new attempt this long after the
/// last one began.
pub const RECOUNT_S: u64 = 1800;
/// An attempt needs at least this many transmissions.
pub const MIN_TX: u32 = 2;
/// A decode older than this is not offered as "how strongly I hear them".
pub const SNR_FRESH_S: u64 = 120;
/// A station that addresses me within this long of my last CQ is taken to be answering it.
pub const CQ_ANSWER_S: u64 = 120;
/// Being addressed counts towards "they started it" only if the latest time was this recent
/// when I first transmit to them (decision 110).
pub const ADDRESSED_FRESH_S: u64 = 300;
/// Band changes (withdrawn, see [`QsyRecord`]): no decode of the station in this long before the click.
pub const QSY_UNHEARD_S: u64 = 120;
/// Band changes (withdrawn, see [`QsyRecord`]): a decode within this long of the click counts as hearing the station.
pub const QSY_DECODE_S: u64 = 300;
/// Band changes (withdrawn, see [`QsyRecord`]): a contact within this long of the click counts.
pub const QSY_CONTACT_S: u64 = 900;

/// Who started it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Init {
    /// I called them.
    Me,
    /// They answered my CQ. Recorded, and left out of the gate's count.
    Cq,
    /// They called me when I was not calling CQ, and I answered. Counted.
    Tail,
}

/// A score as the client had it, and whether the operator could see it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Score {
    pub p: f32,
    pub shown: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRecord {
    pub v: u8,
    /// My callsign, without prefix or suffix.
    pub call: String,
    pub app: String,
    /// The first transmission.
    pub t: u64,
    pub band: String,
    pub mode: String,
    /// My locator, four characters.
    pub me: String,
    pub dx: String,
    /// How strongly my own radio last decoded them before I called, if recently.
    pub snr: Option<i32>,
    pub snr_age: Option<u64>,
    pub ntx: u32,
    pub init: Init,
    pub p: Option<f32>,
    pub shown: Option<bool>,
    /// A contact was made: it was logged, or they ended the exchange with RR73, RRR or 73.
    pub ok: bool,
    /// It went into the log. False with `ok` true means the 73 was seen and no log entry.
    pub logged: bool,
}

/// A band change. Withdrawn on 2026-12-15: do not make or send one. The server still answers
/// one as before and stores it nowhere. Kept so that programs built on this version still compile.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QsyRecord {
    pub v: u8,
    /// My callsign, without prefix or suffix.
    pub call: String,
    pub app: String,
    /// The click.
    pub t: u64,
    pub band: String,
    pub mode: String,
    pub me: String,
    pub dx: String,
    /// Where the click was: "needed", "spots", "map", "pounce".
    pub surface: String,
    /// Which rule had admitted the station to that list.
    pub rule: String,
    pub p: Option<f32>,
    pub shown: Option<bool>,
    pub decoded: bool,
    /// A contact was made: it was logged, or they ended the exchange with RR73, RRR or 73.
    pub ok: bool,
    /// It went into the log. False with `ok` true means the 73 was seen and no log entry.
    pub logged: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Record {
    Call(CallRecord),
    /// Withdrawn: see [`QsyRecord`]. Made only after [`Tracker::on_band_click`].
    Qsy(QsyRecord),
}

impl Record {
    /// Whether this record is one the gate counts. The analysis counts the first 100 of these
    /// per operator; clients keep sending.
    pub fn counts(&self) -> bool {
        match self {
            Record::Call(c) => c.init != Init::Cq,
            Record::Qsy(_) => true,
        }
    }
}

/// Whether the server holds a score reply it can check `record` against: one of `replies`,
/// the times of successful score replies, came in the three minutes before the call. A call
/// record without one is not sent. Band-change records do not need one.
pub fn has_fresh_reply(record: &Record, replies: &[u64]) -> bool {
    match record {
        Record::Call(c) => replies.iter().any(|&r| r <= c.t && c.t <= r + REPLY_FRESH_S),
        Record::Qsy(_) => true,
    }
}

/// The callsign without a portable suffix or a visiting prefix, as the server takes it: of the
/// parts between slashes, the longest shaped as an amateur callsign, the later on a tie, since
/// a prefix goes before the callsign (VE3/K1A is K1A, K1A/QRPP is K1A). With no such part, the
/// longest, the first on a tie.
pub fn base_call(call: &str) -> String {
    let call = call.trim().trim_matches(|c| c == '<' || c == '>').to_ascii_uppercase();
    let parts = || call.split('/');
    let best = match parts().filter(|p| is_amateur(p)).reduce(|a, b| if b.len() >= a.len() { b } else { a }) {
        Some(p) => p,
        None => parts().reduce(|a, b| if b.len() > a.len() { b } else { a }).unwrap_or(""),
    };
    best.to_string()
}

/// Whether the server takes `call` as the operator's own callsign (decision 121, its
/// `ownCall`): 3 to 11 of `A-Z`, `0-9` and `/`, with a letter and a digit, and some part
/// between slashes shaped as an amateur callsign. The string as sent: no trimming, no case
/// change. It reads the shape only and proves nothing about a licence.
pub fn is_amateur_call(call: &str) -> bool {
    (3..=11).contains(&call.len())
        && call.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'/')
        && call.bytes().any(|b| b.is_ascii_uppercase())
        && call.bytes().any(|b| b.is_ascii_digit())
        && call.split('/').any(is_amateur)
}

/// Decision 121: shaped as an amateur callsign can be (ITU Radio Regulations, Article 19):
/// capitals and digits, ends in a letter, does not start with two digits, has a digit second,
/// third or fourth, and has no run of six digits. The server's AMATEUR.
fn is_amateur(p: &str) -> bool {
    let b = p.as_bytes();
    b.iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && b.last().is_some_and(u8::is_ascii_uppercase)
        && !(b.len() >= 2 && b[0].is_ascii_digit() && b[1].is_ascii_digit())
        && b.iter().skip(1).take(3).any(u8::is_ascii_digit)
        && !b.windows(6).any(|w| w.iter().all(u8::is_ascii_digit))
}

type Key = (String, String, String);

struct Attempt {
    t: u64,
    ntx: u32,
    init: Init,
    snr: Option<(i32, u64)>,
    score: Option<Score>,
    ok: bool,
    logged: bool,
    done: bool,
}

struct Qsy {
    t: u64,
    surface: String,
    rule: String,
    score: Option<Score>,
    decoded: bool,
    ok: bool,
    logged: bool,
}

#[derive(Clone, Copy)]
struct Heard {
    t: u64,
    snr: i32,
    /// When they last addressed me, and whether that was soon after a CQ of mine.
    addressed_me: Option<(u64, bool)>,
}

pub struct Tracker {
    call: String,
    me: String,
    app: String,
    last_cq: Option<u64>,
    /// By station and band.
    heard: HashMap<(String, String), Heard>,
    /// The latest attempt for each station, band and mode, open or finished.
    attempts: HashMap<Key, Attempt>,
    qsys: HashMap<Key, Qsy>,
}

impl Tracker {
    /// `app` names the client and its version, as "nexus/1.2.3".
    pub fn new(my_call: &str, my_locator: &str, app: &str) -> Self {
        Self {
            call: base_call(my_call),
            me: my_locator.chars().take(4).collect::<String>().to_ascii_uppercase(),
            app: app.to_string(),
            last_cq: None,
            heard: HashMap::new(),
            attempts: HashMap::new(),
            qsys: HashMap::new(),
        }
    }

    /// I transmitted a CQ.
    pub fn on_cq(&mut self, t: u64) {
        self.last_cq = Some(t);
    }

    /// I transmitted a message addressed to `to`. `score` is what the client holds for
    /// that station now; only the one at the first transmission is kept.
    pub fn on_tx(&mut self, t: u64, to: &str, band: &str, mode: &str, score: Option<Score>) {
        let dx = base_call(to);
        let key = (dx.clone(), band.to_string(), mode.to_string());
        if let Some(a) = self.attempts.get_mut(&key) {
            if t < a.t + RECOUNT_S {
                if !a.done && t <= a.t + SUCCESS_S {
                    a.ntx += 1;
                }
                return;
            }
        }
        let heard = self.heard.get(&(dx, band.to_string())).copied();
        let init = match heard.and_then(|h| h.addressed_me).filter(|a| t.saturating_sub(a.0) <= ADDRESSED_FRESH_S) {
            Some((_, true)) => Init::Cq,
            Some((_, false)) => Init::Tail,
            None => Init::Me,
        };
        let snr = heard.filter(|h| t.saturating_sub(h.t) <= SNR_FRESH_S).map(|h| (h.snr, t.saturating_sub(h.t)));
        self.attempts.insert(key, Attempt { t, ntx: 1, init, snr, score, ok: false, logged: false, done: false });
    }

    /// My radio decoded a message from `from`. `to_me` says it was addressed to me.
    pub fn on_decode(&mut self, t: u64, from: &str, snr: i32, to_me: bool, band: &str) {
        let dx = base_call(from);
        let after_cq = self.last_cq.is_some_and(|cq| t.saturating_sub(cq) <= CQ_ANSWER_S);
        let h = self.heard.entry((dx.clone(), band.to_string())).or_insert(Heard { t, snr, addressed_me: None });
        h.t = t;
        h.snr = snr;
        if to_me {
            h.addressed_me = Some((t, after_cq));
        }
        for (key, q) in self.qsys.iter_mut() {
            if key.0 == dx && key.1 == band && t >= q.t && t <= q.t + QSY_DECODE_S {
                q.decoded = true;
            }
        }
    }

    /// A contact went into the log. `qso_time` is when the contact ended, which may be
    /// well before this is called.
    pub fn on_logged(&mut self, qso_time: u64, call: &str, band: &str, mode: &str) {
        let key = (base_call(call), band.to_string(), mode.to_string());
        if let Some(a) = self.attempts.get_mut(&key) {
            if !a.done && qso_time >= a.t && qso_time <= a.t + SUCCESS_S {
                a.ok = true;
                a.logged = true;
            }
        }
        if let Some(q) = self.qsys.get_mut(&key) {
            if qso_time >= q.t && qso_time <= q.t + QSY_CONTACT_S {
                q.ok = true;
                q.logged = true;
            }
        }
    }

    /// The station ended the exchange with me: it sent me RR73, RRR or 73. That is a
    /// contact whether or not the operator logs it.
    pub fn on_sign_off(&mut self, t: u64, from: &str, band: &str, mode: &str) {
        let key = (base_call(from), band.to_string(), mode.to_string());
        if let Some(a) = self.attempts.get_mut(&key) {
            if !a.done && t >= a.t && t <= a.t + SUCCESS_S {
                a.ok = true;
            }
        }
        if let Some(q) = self.qsys.get_mut(&key) {
            if t >= q.t && t <= q.t + QSY_CONTACT_S {
                q.ok = true;
            }
        }
    }

    /// The operator clicked a station on a list or alert, to go to its band. It becomes a
    /// band-change event only if my radio had not just decoded that station there.
    ///
    /// Withdrawn on 2026-12-15: do not call this. It is the only thing that makes a
    /// [`QsyRecord`], which the server no longer stores.
    #[allow(clippy::too_many_arguments)]
    pub fn on_band_click(&mut self, t: u64, call: &str, band: &str, mode: &str, surface: &str, rule: &str, score: Option<Score>) {
        let dx = base_call(call);
        let just_heard = self.heard.get(&(dx.clone(), band.to_string())).is_some_and(|h| t.saturating_sub(h.t) <= QSY_UNHEARD_S);
        let key = (dx, band.to_string(), mode.to_string());
        if just_heard || self.qsys.contains_key(&key) {
            return;
        }
        self.qsys.insert(key, Qsy { t, surface: surface.to_string(), rule: rule.to_string(), score, decoded: false, ok: false, logged: false });
    }

    /// Records that are now settled, each given once. Call it every few seconds.
    pub fn tick(&mut self, now: u64) -> Vec<Record> {
        let mut out = Vec::new();
        for ((dx, band, mode), a) in self.attempts.iter_mut() {
            // A 73 alone does not settle it: the log entry usually follows.
            if a.done || !(a.logged || now >= a.t + SUCCESS_S + LOG_GRACE_S) {
                continue;
            }
            a.done = true;
            if a.ntx < MIN_TX {
                continue;
            }
            out.push(Record::Call(CallRecord {
                v: 1, call: self.call.clone(), app: self.app.clone(), t: a.t,
                band: band.clone(), mode: mode.clone(), me: self.me.clone(), dx: dx.clone(),
                snr: a.snr.map(|s| s.0), snr_age: a.snr.map(|s| s.1), ntx: a.ntx, init: a.init,
                p: a.score.map(|s| s.p), shown: a.score.map(|s| s.shown), ok: a.ok, logged: a.logged,
            }));
        }
        let settled: Vec<Key> = self.qsys.iter().filter(|(_, q)| q.logged || now >= q.t + QSY_CONTACT_S).map(|(k, _)| k.clone()).collect();
        for key in settled {
            let q = self.qsys.remove(&key).expect("just listed");
            out.push(Record::Qsy(QsyRecord {
                v: 1, call: self.call.clone(), app: self.app.clone(), t: q.t,
                band: key.1, mode: key.2, me: self.me.clone(), dx: key.0,
                surface: q.surface, rule: q.rule,
                p: q.score.map(|s| s.p), shown: q.score.map(|s| s.shown), decoded: q.decoded, ok: q.ok, logged: q.logged,
            }));
        }
        // Forget what can no longer matter, so a long session does not grow without end.
        self.attempts.retain(|_, a| now < a.t + RECOUNT_S);
        self.heard.retain(|_, h| now < h.t + RECOUNT_S);
        out.sort_by_key(|r| match r {
            Record::Call(c) => c.t,
            Record::Qsy(q) => q.t,
        });
        out
    }
}
