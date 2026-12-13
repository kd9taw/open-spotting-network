//! Whole WSJT-X sessions, played as WSJT-X would send them, checked against the records the
//! operator is shown. The rules under test (docs/tester-guide.md): a station called twice or
//! more makes one record whether or not it answers; a station called once makes none; a
//! contact counts when it is logged, or when the other station sends RR73, RRR or 73.
//!
//! Each script is played twice. Once over loopback UDP into the real listener, which stamps
//! each datagram with the wall clock, so a whole session arrives within the same second or
//! two; the fifteen minutes it takes an unlogged attempt to settle are then let pass with
//! one tick. And once into `Core::datagram`, the call the listener makes, at the times the
//! script gives, so the rules' clocks see a real session's spacing. Both must give the
//! same records.
mod support;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use osn_companion::core::Core;
use osn_companion::listener::{bind, listen, now};
use osn_outcome::{LOG_GRACE_S, SUCCESS_S};
use support::wsjtx::{qso_logged, status, Packet, StatusFields};
use support::{empty_score_reply, Dir, T0};

const ME: &str = "W9XYZ";
const MY_GRID: &str = "EN52wa";
const FT8_20M: u64 = 14_074_000;
const FT4_20M: u64 = 14_080_000;
const FT8_40M: u64 = 7_074_000;
/// The dial the UDP driver ends on, so it can tell everything before it has been read.
const SENTINEL_HZ: u64 = 50_313_000;

/// One operator's WSJT-X session, as the datagrams it sends and when, in milliseconds from
/// the start. `base` is the start in seconds since 1970, for the times inside messages.
struct Script {
    base: u64,
    ms: u64,
    dial_hz: u64,
    mode: &'static str,
    dx: String,
    tx_enabled: bool,
    events: Vec<(u64, Vec<u8>)>,
}

impl Script {
    fn new(base: u64, mode: &'static str, dial_hz: u64) -> Self {
        let mut s = Script { base, ms: 0, dial_hz, mode, dx: String::new(), tx_enabled: false, events: Vec::new() };
        s.heartbeat();
        s.status(false, "");
        s
    }

    /// One T/R period: 15 s for FT8, 7.5 s for FT4.
    fn period_ms(&self) -> u64 {
        if self.mode == "FT4" { 7_500 } else { 15_000 }
    }

    /// Seconds since 1970 now.
    fn t(&self) -> u64 {
        self.base + self.ms / 1000
    }

    fn push(&mut self, bytes: Vec<u8>) {
        self.events.push((self.ms, bytes));
    }

    /// Schema 3, as WSJT-X 2.6 and 2.7 send it every 15 seconds.
    fn heartbeat(&mut self) {
        let mut p = Packet::new(0);
        p.u32(3).str("2.7.0").str("e1b9e6");
        self.push(p.0);
    }

    fn status(&mut self, transmitting: bool, tx_message: &str) {
        let dx = self.dx.clone();
        self.push(status(StatusFields {
            dial_hz: self.dial_hz, mode: self.mode, dx_call: &dx, tx_enabled: self.tx_enabled, transmitting, decoding: false,
            de_call: ME, de_grid: MY_GRID, tx_message: Some(tx_message),
        }));
    }

    /// The operator double-clicks a decode of `dx`, which fills in the DX call and turns
    /// Enable Tx on.
    fn pick(&mut self, dx: &str, first_message: &str) {
        self.dx = dx.to_string();
        self.tx_enabled = true;
        self.status(false, first_message);
    }

    /// I transmit `text` for one period: a status as it starts and one as it stops.
    fn tx(&mut self, text: &str) {
        let start = self.ms;
        self.status(true, text);
        self.ms += self.period_ms() * 84 / 100;
        self.status(false, text);
        self.ms = start + self.period_ms();
    }

    /// I receive for one period; the decodes arrive as it ends. Each is (SNR, message).
    fn rx(&mut self, decodes: &[(i32, &str)]) {
        let start = self.ms;
        self.ms += self.period_ms() * 9 / 10;
        let mode = if self.mode == "FT4" { "+" } else { "~" };
        let time_of_day = ((self.base + start / 1000) % 86_400) as u32;
        for (snr, text) in decodes {
            let mut p = Packet::new(2);
            p.bool(true).u32(time_of_day * 1000).i32(*snr).f64(0.2).u32(1_200).str(mode).str(text).bool(false).bool(false);
            self.push(p.0);
        }
        self.ms = start + self.period_ms();
        if self.ms.is_multiple_of(15_000) {
            self.heartbeat();
        }
    }

    /// I call `dx` with `text` and listen for an answer, `n` times.
    fn call(&mut self, text: &str, n: usize, heard: &[(i32, &str)]) {
        for _ in 0..n {
            self.tx(text);
            self.rx(heard);
        }
    }

    /// The operator accepts the Log QSO prompt for the contact with the current DX station,
    /// which started at `time_on` (seconds since 1970). WSJT-X sends QSOLogged, then the
    /// ADIF record, then clears the DX call.
    fn log(&mut self, time_on: u64) {
        let (dx, t) = (self.dx.clone(), self.t());
        self.push(qso_logged(t, &dx, self.dial_hz, self.mode, "", time_on));
        let mut adif = Packet::new(12);
        adif.str(&format!("<call:{}>{dx} <mode:{}>{} <eor>", dx.len(), self.mode.len(), self.mode));
        self.push(adif.0);
        self.dx.clear();
        self.tx_enabled = false;
        self.status(false, "");
    }

    /// The operator gives up on the current station: Enable Tx off, DX call left as it is.
    fn halt(&mut self) {
        self.tx_enabled = false;
        self.status(false, "");
    }

    /// The operator changes band. WSJT-X turns Enable Tx off and says so.
    fn band(&mut self, dial_hz: u64) {
        self.dial_hz = dial_hz;
        self.dx.clear();
        self.tx_enabled = false;
        self.status(false, "");
    }

    fn wait(&mut self, periods: u64) {
        for _ in 0..periods {
            self.rx(&[]);
        }
    }
}

/// One record as the operator sees it in the outbox, without the fields that depend on the
/// clock of the run (`t`, `snrAge`) or are the same in every record.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Clone)]
struct Out {
    dx: String,
    band: String,
    mode: String,
    ntx: u64,
    snr: Option<i64>,
    ok: bool,
    logged: bool,
    init: String,
}

fn out(dx: &str, band: &str, mode: &str, ntx: u64, snr: Option<i64>, ok: bool, logged: bool) -> Out {
    Out { dx: dx.into(), band: band.into(), mode: mode.into(), ntx, snr, ok, logged, init: "me".into() }
}

fn records(outbox: &str) -> Vec<Out> {
    let mut all: Vec<Out> = outbox
        .lines()
        .map(|line| {
            let v: serde_json::Value = serde_json::from_str(line).expect("each outbox line is a record");
            assert_eq!((&v["kind"], &v["v"], &v["call"], &v["me"]), (&"call".into(), &1.into(), &ME.into(), &"EN52".into()), "{line}");
            Out {
                dx: v["dx"].as_str().unwrap().into(),
                band: v["band"].as_str().unwrap().into(),
                mode: v["mode"].as_str().unwrap().into(),
                ntx: v["ntx"].as_u64().unwrap(),
                snr: v["snr"].as_i64(),
                ok: v["ok"].as_bool().unwrap(),
                logged: v["logged"].as_bool().unwrap(),
                init: v["init"].as_str().unwrap().into(),
            }
        })
        .collect();
    all.sort();
    all
}

fn core(dir: &Dir) -> Core {
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let mut settings = core.settings().clone();
    settings.send_outcomes = true;
    core.save_settings(settings).unwrap();
    core
}

/// Plays the script over loopback UDP into the running listener, then lets the time for
/// every attempt to settle pass.
fn over_udp(script: &dyn Fn(u64) -> Script) -> Vec<Out> {
    let dir = Dir::new("session-udp");
    let core = Arc::new(Mutex::new(core(&dir)));
    let socket = bind("127.0.0.1", 0).unwrap();
    let to = socket.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let thread = {
        let (core, stop) = (core.clone(), stop.clone());
        std::thread::spawn(move || listen(&core, &socket, Duration::from_millis(50), &stop))
    };

    let start = now();
    core.lock().unwrap().score_done(start, empty_score_reply());
    let mut s = script(start);
    s.band(SENTINEL_HZ);
    let wsjtx = UdpSocket::bind("127.0.0.1:0").unwrap();
    for (_, bytes) in &s.events {
        wsjtx.send_to(bytes, to).unwrap();
        std::thread::sleep(Duration::from_millis(2));
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while core.lock().unwrap().view(now()).station.is_none_or(|st| st.band != "6m") {
        assert!(Instant::now() < deadline, "the listener did not read the whole script");
        std::thread::sleep(Duration::from_millis(10));
    }
    stop.store(true, Ordering::Relaxed);
    thread.join().unwrap();
    let mut core = core.lock().unwrap();
    core.tick(now() + SUCCESS_S + LOG_GRACE_S + 1);
    records(&core.view(now()).outbox)
}

/// Plays the script into the core at the times it gives, settling as the listener does.
fn timed(script: &dyn Fn(u64) -> Script) -> Vec<Out> {
    let dir = Dir::new("session-timed");
    let mut core = core(&dir);
    let s = script(T0);
    let mut last_reply = 0;
    for (ms, bytes) in &s.events {
        let t = T0 + ms / 1000;
        // A score reply about once a minute, as the program asks, so every call has one.
        if t >= last_reply + 60 {
            core.score_done(t, empty_score_reply());
            last_reply = t;
        }
        core.datagram(t, bytes);
        core.tick(t);
    }
    core.tick(s.t() + SUCCESS_S + LOG_GRACE_S + 1);
    records(&core.view(s.t()).outbox)
}

/// The records the script makes, the same whichever way it is played.
fn play(script: impl Fn(u64) -> Script) -> Vec<Out> {
    let a = over_udp(&script);
    let b = timed(&script);
    assert_eq!(a, b, "over UDP and with the script's own timing");
    a
}

fn sorted(mut v: Vec<Out>) -> Vec<Out> {
    v.sort();
    v
}

/// I answer K1ABC's CQ and work them: my call, their report, my R-report, their RR73, my 73.
fn contact(s: &mut Script, logged: bool) {
    s.rx(&[(-12, "CQ K1ABC FN42"), (-3, "CQ DL1XYZ JO62")]);
    s.pick("K1ABC", "K1ABC W9XYZ EN52");
    let time_on = s.t();
    s.tx("K1ABC W9XYZ EN52");
    s.rx(&[(-10, "W9XYZ K1ABC -09")]);
    s.tx("K1ABC W9XYZ R-10");
    s.rx(&[(-9, "W9XYZ K1ABC RR73")]);
    s.tx("K1ABC W9XYZ 73");
    if logged {
        s.log(time_on);
    } else {
        s.halt();
    }
}

#[test]
fn a_logged_contact_makes_one_record_ok_and_logged() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        contact(&mut s, true);
        s
    });
    assert_eq!(got, [out("K1ABC", "20m", "FT8", 3, Some(-12), true, true)]);
}

#[test]
fn a_contact_ended_by_their_rr73_but_not_logged_makes_one_record_ok_not_logged() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        contact(&mut s, false);
        s
    });
    assert_eq!(got, [out("K1ABC", "20m", "FT8", 3, Some(-12), true, false)]);
}

#[test]
fn rrr_and_73_end_a_contact_as_rr73_does() {
    for end in ["RRR", "73"] {
        let got = play(|base| {
            let mut s = Script::new(base, "FT8", FT8_20M);
            s.rx(&[(-7, "CQ K1ABC FN42")]);
            s.pick("K1ABC", "K1ABC W9XYZ EN52");
            s.tx("K1ABC W9XYZ EN52");
            s.rx(&[(-8, "W9XYZ K1ABC -09")]);
            s.tx("K1ABC W9XYZ R-10");
            let last = format!("W9XYZ K1ABC {end}");
            s.rx(&[(-8, last.as_str())]);
            s.halt();
            s
        });
        assert_eq!(got, [out("K1ABC", "20m", "FT8", 2, Some(-7), true, false)], "ended with {end}");
    }
}

#[test]
fn a_station_called_four_times_that_never_answers_makes_one_failed_record() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        s.rx(&[(-15, "CQ K2DEF FN31")]);
        s.pick("K2DEF", "K2DEF W9XYZ EN52");
        // They answer someone else, then CQ again, and never come back to me.
        s.call("K2DEF W9XYZ EN52", 4, &[(-14, "KA1AAA K2DEF -11"), (-16, "CQ K2DEF FN31")]);
        s.halt();
        s
    });
    assert_eq!(got, [out("K2DEF", "20m", "FT8", 4, Some(-15), false, false)]);
}

#[test]
fn a_station_called_once_makes_no_record() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        s.rx(&[(-15, "CQ K3GHI EM79")]);
        s.pick("K3GHI", "K3GHI W9XYZ EN52");
        s.tx("K3GHI W9XYZ EN52");
        s.rx(&[(-14, "W1AW K3GHI -07")]);
        s.halt();
        s.wait(4);
        s
    });
    assert!(got.is_empty(), "{got:?}");
}

#[test]
fn a_station_called_once_that_answers_and_sends_rr73_still_makes_no_record() {
    // One transmission is below the two an attempt needs, even when it is a contact.
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        s.rx(&[(-15, "CQ K3GHI EM79")]);
        s.pick("K3GHI", "K3GHI W9XYZ EN52");
        s.tx("K3GHI W9XYZ EN52");
        s.rx(&[(-14, "W9XYZ K3GHI RR73")]);
        s.halt();
        s
    });
    assert!(got.is_empty(), "{got:?}");
}

#[test]
fn a_whole_ft4_session_is_recorded_as_ft4() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT4", FT4_20M);
        // Logged.
        s.rx(&[(-6, "CQ JA1ZZZ PM95")]);
        s.pick("JA1ZZZ", "JA1ZZZ W9XYZ EN52");
        let time_on = s.t();
        s.tx("JA1ZZZ W9XYZ EN52");
        s.rx(&[(-8, "W9XYZ JA1ZZZ -12")]);
        s.tx("JA1ZZZ W9XYZ R-06");
        s.rx(&[(-7, "W9XYZ JA1ZZZ RR73")]);
        s.tx("JA1ZZZ W9XYZ 73");
        s.log(time_on);
        // RR73 and no log.
        s.rx(&[(-11, "CQ VK3AB QF22")]);
        s.pick("VK3AB", "VK3AB W9XYZ EN52");
        s.tx("VK3AB W9XYZ EN52");
        s.rx(&[(-13, "W9XYZ VK3AB -15")]);
        s.tx("VK3AB W9XYZ R-11");
        s.rx(&[(-12, "W9XYZ VK3AB RR73")]);
        s.halt();
        // No answer to three calls.
        s.rx(&[(-18, "CQ ZL2XX RF70")]);
        s.pick("ZL2XX", "ZL2XX W9XYZ EN52");
        s.call("ZL2XX W9XYZ EN52", 3, &[]);
        s.halt();
        // Called once.
        s.rx(&[(-4, "CQ G4ABC IO91")]);
        s.pick("G4ABC", "G4ABC W9XYZ EN52");
        s.call("G4ABC W9XYZ EN52", 1, &[]);
        s.halt();
        s
    });
    assert_eq!(
        got,
        sorted(vec![
            out("JA1ZZZ", "20m", "FT4", 3, Some(-6), true, true),
            out("VK3AB", "20m", "FT4", 2, Some(-11), true, false),
            out("ZL2XX", "20m", "FT4", 3, Some(-18), false, false),
        ])
    );
}

#[test]
fn a_mixed_session_with_abandoned_calls_and_a_band_change_makes_exactly_the_right_records() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        // 20m. K1ABC twice, no answer; I give up and go to K2DEF.
        s.rx(&[(-12, "CQ K1ABC FN42"), (-15, "CQ K2DEF FN31"), (-20, "CQ K4XYZ EM12")]);
        s.pick("K1ABC", "K1ABC W9XYZ EN52");
        s.call("K1ABC W9XYZ EN52", 2, &[(-13, "KA1AAA K1ABC -05"), (-16, "CQ K2DEF FN31")]);
        // K2DEF answers the first call, sends RR73, and I log it.
        s.pick("K2DEF", "K2DEF W9XYZ EN52");
        let time_on = s.t();
        s.tx("K2DEF W9XYZ EN52");
        s.rx(&[(-17, "W9XYZ K2DEF -18"), (-11, "CQ K1ABC FN42")]);
        s.tx("K2DEF W9XYZ R-16");
        s.rx(&[(-18, "W9XYZ K2DEF RR73")]);
        s.tx("K2DEF W9XYZ 73");
        s.log(time_on);
        // Back to K1ABC for two more calls: the same attempt as before, now four calls.
        s.pick("K1ABC", "K1ABC W9XYZ EN52");
        s.call("K1ABC W9XYZ EN52", 2, &[(-10, "CQ K1ABC FN42")]);
        // K4XYZ called once, then abandoned.
        s.pick("K4XYZ", "K4XYZ W9XYZ EN52");
        s.call("K4XYZ W9XYZ EN52", 1, &[(-21, "CQ K4XYZ EM12")]);
        s.halt();

        // 40m.
        s.band(FT8_40M);
        s.rx(&[(-9, "CQ DL1XYZ JO62"), (-14, "CQ EA8ZZ IL18")]);
        // DL1XYZ once: no record.
        s.pick("DL1XYZ", "DL1XYZ W9XYZ EN52");
        s.call("DL1XYZ W9XYZ EN52", 1, &[(-14, "CQ EA8ZZ IL18")]);
        // EA8ZZ answers the third call and ends with RR73; I never log it.
        s.pick("EA8ZZ", "EA8ZZ W9XYZ EN52");
        s.call("EA8ZZ W9XYZ EN52", 2, &[(-13, "CQ EA8ZZ IL18")]);
        s.tx("EA8ZZ W9XYZ EN52");
        s.rx(&[(-12, "W9XYZ EA8ZZ -10")]);
        s.tx("EA8ZZ W9XYZ R-12");
        s.rx(&[(-11, "W9XYZ EA8ZZ RR73")]);
        s.halt();
        // A 73 from DL1XYZ to someone else does not make my once-called attempt a contact
        // or a record.
        s.rx(&[(-9, "K9ZZZ DL1XYZ 73")]);
        s
    });
    assert_eq!(
        got,
        sorted(vec![
            out("K1ABC", "20m", "FT8", 4, Some(-12), false, false),
            out("K2DEF", "20m", "FT8", 3, Some(-16), true, true),
            out("EA8ZZ", "40m", "FT8", 4, Some(-14), true, false),
        ])
    );
}

#[test]
fn a_call_that_spans_a_band_change_is_two_attempts_of_one_call_each() {
    // As the rules stand an attempt is per station, band and mode, so one call on each of
    // two bands makes no record.
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        s.rx(&[(-12, "CQ K1ABC FN42")]);
        s.pick("K1ABC", "K1ABC W9XYZ EN52");
        s.call("K1ABC W9XYZ EN52", 1, &[]);
        s.band(FT8_40M);
        s.rx(&[(-9, "CQ K1ABC FN42")]);
        s.pick("K1ABC", "K1ABC W9XYZ EN52");
        s.call("K1ABC W9XYZ EN52", 1, &[]);
        s.halt();
        s
    });
    assert!(got.is_empty(), "{got:?}");
}

#[test]
fn a_station_that_calls_me_unasked_is_recorded_as_a_tail_ender() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        s.rx(&[(-8, "W9XYZ K4XYZ EM12")]);
        s.pick("K4XYZ", "K4XYZ W9XYZ -08");
        s.tx("K4XYZ W9XYZ -08");
        s.rx(&[(-9, "W9XYZ K4XYZ R-07")]);
        s.tx("K4XYZ W9XYZ RR73");
        s.rx(&[(-9, "W9XYZ K4XYZ 73")]);
        s.halt();
        s
    });
    assert_eq!(got, [Out { init: "tail".into(), ..out("K4XYZ", "20m", "FT8", 2, Some(-8), true, false) }]);
}

#[test]
fn a_station_answering_my_cq_is_recorded_but_marked_so() {
    let got = play(|base| {
        let mut s = Script::new(base, "FT8", FT8_20M);
        s.tx_enabled = true;
        s.tx("CQ W9XYZ EN52");
        s.rx(&[(-8, "W9XYZ K4XYZ EM12")]);
        s.pick("K4XYZ", "K4XYZ W9XYZ -08");
        s.tx("K4XYZ W9XYZ -08");
        s.rx(&[(-9, "W9XYZ K4XYZ R-07")]);
        s.tx("K4XYZ W9XYZ RR73");
        s.rx(&[(-9, "W9XYZ K4XYZ 73")]);
        s.halt();
        s
    });
    assert_eq!(got, [Out { init: "cq".into(), ..out("K4XYZ", "20m", "FT8", 2, Some(-8), true, false) }]);
}
