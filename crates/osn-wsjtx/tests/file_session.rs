//! The session fed from WSJT-X's files, and the one clock that lets the files and UDP make
//! the same tracker calls.

mod common;
use common::*;

use std::fs;
use std::path::Path;

use osn_outcome::{has_fresh_reply, Init, Record, Score};
use osn_wsjtx::{parse_adif_record, parse_all_txt_line, JtdxAllTxt, Session};
use serde_json::Value;

/// 2026-12-03 00:00:00 UTC: a midnight, and a slot edge for both modes.
const T0: u64 = 1_796_256_000;

/// `yyMMdd_hhmmss`, as ALL.TXT stamps a line, and `yyyyMMdd`, `hhmmss` as ADIF dates a contact.
fn stamp(t: u64) -> (String, String, String) {
    let days = (t / 86_400) as i64;
    let s = t % 86_400;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    let hms = format!("{:02}{:02}{:02}", s / 3600, s % 3600 / 60, s % 60);
    (format!("{:02}{m:02}{d:02}_{hms}", y % 100), format!("{y:04}{m:02}{d:02}"), hms)
}

fn dial_mhz(band: &str, mode: &str) -> &'static str {
    match (band, mode) {
        ("20m", "FT4") => "14.080",
        ("20m", _) => "14.074",
        ("17m", _) => "18.100",
        ("40m", _) => "7.074",
        other => panic!("no dial for {other:?}"),
    }
}

/// An ALL.TXT `Rx` line for a decode in the slot that starts at `slot_start`.
fn rx(slot_start: u64, band: &str, mode: &str, snr: i32, message: &str) -> String {
    format!("{}{:>10} Rx {mode:<6}{snr:>4}  0.1 1234 {message}\n", stamp(slot_start).0, dial_mhz(band, mode))
}

/// An ALL.TXT `Tx` line written at `t`.
fn tx_line(t: u64, band: &str, mode: &str, message: &str) -> String {
    format!("{}{:>10} Tx {mode:<6}   0  0.0 1500 {message}\n", stamp(t).0, dial_mhz(band, mode))
}

/// A wsjtx_log.adi record, as WSJT-X writes one.
fn logged(time_off: u64, call: &str, band: &str, mode: &str) -> String {
    let (_, date, time) = stamp(time_off);
    let freq = format!("{}000", dial_mhz(band, mode));
    let mode = if mode == "FT4" { "<mode:4>MFSK <submode:3>FT4".to_string() } else { format!("<mode:{}>{mode}", mode.len()) };
    format!(
        "<call:{}>{call} <gridsquare:4>FN42 {mode} <rst_sent:3>-10 <rst_rcvd:3>-12 <qso_date:8>{date} <time_on:6>{time} \
         <qso_date_off:8>{date} <time_off:6>{time} <band:{}>{band} <freq:{}>{freq} <station_callsign:6>Q0TEST <eor>\n",
        call.len(),
        band.len(),
        freq.len()
    )
}

fn feed_line(s: &mut Session, text: &str) {
    s.feed_line(&parse_all_txt_line(text.as_bytes()).unwrap_or_else(|e| panic!("{e:?}: {text:?}")));
}

fn feed_adif(s: &mut Session, text: &str) {
    let (_, qso) = parse_adif_record(text.as_bytes());
    s.feed_logged(&qso.unwrap_or_else(|e| panic!("{e:?}: {text:?}")));
}

fn call_record(records: &[Record]) -> &osn_outcome::CallRecord {
    match records {
        [Record::Call(c)] => c,
        other => panic!("expected one call record, got {other:?}"),
    }
}

fn session() -> Session {
    let mut s = Session::new("companion/0.1");
    s.set_my_station("W9XYZ", "EN52wa");
    s
}

#[test]
fn a_whole_contact_from_the_files_alone_becomes_one_successful_record() {
    let mut s = session();
    let t = T0 + 3600;
    feed_line(&mut s, &rx(t, "20m", "FT8", -12, "CQ K1ABC FN42"));
    s.set_score("K1ABC", Score { p: 0.7, shown: true });
    feed_line(&mut s, &tx_line(t + 15, "20m", "FT8", "K1ABC W9XYZ EN52"));
    feed_line(&mut s, &rx(t + 30, "20m", "FT8", -5, "W9XYZ K1ABC -09"));
    feed_line(&mut s, &tx_line(t + 45, "20m", "FT8", "K1ABC W9XYZ R-12"));
    feed_line(&mut s, &rx(t + 60, "20m", "FT8", -5, "W9XYZ K1ABC RR73"));
    feed_adif(&mut s, &logged(t + 75, "K1ABC", "20m", "FT8"));
    let out = s.tick(t + 81);
    let c = call_record(&out);
    assert!(c.ok && c.logged);
    assert_eq!((c.t, c.ntx, c.init, c.snr, c.snr_age), (t + 15, 2, Init::Me, Some(-12), Some(2)), "the decode is placed 13 s into its slot");
    assert_eq!((c.dx.as_str(), c.band.as_str(), c.mode.as_str(), c.me.as_str()), ("K1ABC", "20m", "FT8", "EN52"));
    assert_eq!((c.p, c.shown, c.app.as_str(), c.call.as_str()), (Some(0.7), Some(true), "companion/0.1", "W9XYZ"));
    assert_eq!(s.station(), Some(("W9XYZ".to_string(), "EN52".to_string(), "20m", "FT8".to_string())));
}

#[test]
fn nothing_is_recorded_from_the_files_until_my_station_is_known() {
    let mut s = Session::new("companion/0.1");
    for dt in [0, 30] {
        feed_line(&mut s, &tx_line(T0 + dt, "20m", "FT8", "K1ABC W9XYZ EN52"));
    }
    assert!(s.tick(T0 + 2000).is_empty());
    assert_eq!(s.station(), None);
}

#[test]
fn only_the_first_transmission_line_in_a_slot_counts() {
    let mut s = session();
    // A message changed mid-transmission writes a second line in the same slot.
    feed_line(&mut s, &tx_line(T0 + 15, "20m", "FT8", "K1ABC W9XYZ EN52"));
    feed_line(&mut s, &tx_line(T0 + 21, "20m", "FT8", "QL1XY W9XYZ EN52"));
    feed_line(&mut s, &tx_line(T0 + 27, "20m", "FT8", "K1ABC W9XYZ EN52"));
    // Keyed a fraction early, stamped in the second before the slot.
    feed_line(&mut s, &tx_line(T0 + 44, "20m", "FT8", "K1ABC W9XYZ EN52"));
    let out = s.tick(T0 + 2000);
    let c = call_record(&out);
    assert_eq!((c.dx.as_str(), c.t, c.ntx), ("K1ABC", T0 + 15, 2), "QL1XY was never a transmission of its own");
}

#[test]
fn an_ft4_slot_is_seven_and_a_half_seconds_and_its_decodes_are_placed_six_seconds_in() {
    let mut s = session();
    feed_line(&mut s, &rx(T0, "20m", "FT4", -3, "CQ K1ABC FN42"));
    // Slots start at :00, :07.5, :15; a line keyed at :07.5 is stamped :07.
    for dt in [7, 10, 15, 22] {
        feed_line(&mut s, &tx_line(T0 + dt, "20m", "FT4", "K1ABC W9XYZ EN52"));
    }
    let out = s.tick(T0 + 2000);
    let c = call_record(&out);
    assert_eq!((c.mode.as_str(), c.t, c.ntx, c.snr, c.snr_age), ("FT4", T0 + 7, 3, Some(-3), Some(1)));
}

#[test]
fn lines_in_other_modes_or_off_the_bands_are_left_alone() {
    let mut s = session();
    for dt in [0, 30] {
        feed_line(&mut s, &format!("{}    14.076 Tx JT65     0  0.0 1500 K1ABC W9XYZ EN52\n", stamp(T0 + dt).0));
        feed_line(&mut s, &format!("{}    13.074 Tx FT8      0  0.0 1500 K1ABC W9XYZ EN52\n", stamp(T0 + dt).0));
    }
    assert!(s.tick(T0 + 2000).is_empty());
    assert_eq!(s.station(), None);
}

#[test]
fn decodes_from_the_files_feed_the_list_sent_for_scoring() {
    let mut s = session();
    feed_line(&mut s, &rx(T0, "20m", "FT8", -12, "CQ K1ABC FN42"));
    feed_line(&mut s, &rx(T0 + 15, "20m", "FT8", 3, "QA1ZZZ QL1XYZ JO62"));
    assert_eq!(s.recent_decodes(T0 + 28), [("K1ABC".to_string(), -12), ("QL1XYZ".to_string(), 3)]);
    assert_eq!(s.recent_calls(T0 + 13 + 301), ["QL1XYZ"], "each kept 300 s from its decode time, slot start + 13");
}

// The one clock, on UDP.

fn tx_status(on: bool, text: &str) -> Vec<u8> {
    status(StatusFields { dx_call: "K1ABC", tx_enabled: true, transmitting: on, tx_message: Some(text), ..Default::default() })
}

/// A decode for the slot starting at `slot_start`, as WSJT-X sends it.
fn udp_decode(slot_start: u64, snr: i32, message: &str) -> Vec<u8> {
    decode((slot_start % 86_400) as u32, snr, message)
}

#[test]
fn without_the_switch_udp_decodes_keep_their_arrival_time() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 15, &udp_decode(T0, -12, "CQ K1ABC FN42"));
    for (dt, on) in [(135, true), (148, false), (165, true)] {
        s.feed(T0 + dt, &tx_status(on, "K1ABC W9XYZ EN52"));
    }
    let out = s.tick(T0 + 2000);
    assert_eq!((call_record(&out).snr, call_record(&out).snr_age), (Some(-12), Some(120)));
}

#[test]
fn with_the_slot_clock_on_a_udp_decode_is_placed_13_seconds_into_its_slot() {
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 15, &udp_decode(T0, -12, "CQ K1ABC FN42"));
    for (dt, on) in [(135, true), (148, false), (165, true)] {
        s.feed(T0 + dt, &tx_status(on, "K1ABC W9XYZ EN52"));
    }
    let out = s.tick(T0 + 2000);
    assert_eq!(call_record(&out).snr, None, "slot start + 13 is 122 s before the call");
}

#[test]
fn the_slot_clock_finds_the_right_day_across_midnight() {
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    let midnight = T0 + 86_400;
    s.feed(midnight - 60, &status(StatusFields::default()));
    // The last slot of the day, delivered just after midnight.
    s.feed(midnight + 2, &udp_decode(midnight - 15, -12, "CQ K1ABC FN42"));
    // A decode from a WSJT-X whose clock runs ahead of this computer's, arriving before
    // midnight here: at most 2 s before its slot starts, or it is not live.
    s.feed(midnight - 1, &udp_decode(midnight, -7, "CQ QL1XYZ JO62"));
    assert_eq!(s.recent_decodes(midnight + 13), [("K1ABC".to_string(), -12), ("QL1XYZ".to_string(), -7)]);
    // K1ABC is placed at midnight - 2, QL1XYZ at midnight + 13: each is kept 300 s.
    assert_eq!(s.recent_calls(midnight + 299), ["QL1XYZ"]);
    assert_eq!(s.recent_calls(midnight + 314), Vec::<String>::new());
}

/// One evening as both sources would report it: (slot start, what happened).
enum Step {
    Decode(i32, &'static str),
    Tx(&'static str),
    Logged(&'static str),
}

const EVENING: [(u64, Step); 12] = [
    (0, Step::Decode(-12, "CQ K1ABC FN42")),
    (0, Step::Decode(-20, "CQ QL1XYZ JO62")),
    (15, Step::Tx("K1ABC W9XYZ EN52")),
    (30, Step::Decode(-9, "W9XYZ K1ABC -09")),
    (45, Step::Tx("K1ABC W9XYZ R-12")),
    (60, Step::Decode(-8, "W9XYZ K1ABC RR73")),
    (75, Step::Logged("K1ABC")),
    (120, Step::Tx("CQ W9XYZ EN52")),
    (135, Step::Decode(-3, "W9XYZ QA1ZZZ PM95")),
    (150, Step::Tx("QA1ZZZ W9XYZ -03")),
    (180, Step::Tx("QA1ZZZ W9XYZ -03")),
    (240, Step::Tx("QL1XYZ W9XYZ EN52")),
];

fn records_json(records: Vec<Record>) -> Vec<Value> {
    records.iter().map(|r| serde_json::to_value(r).unwrap()).collect()
}

fn evening_from_files(t0: u64) -> Vec<Value> {
    let mut s = session();
    for (dt, step) in &EVENING {
        match step {
            Step::Decode(snr, m) => feed_line(&mut s, &rx(t0 + dt, "20m", "FT8", *snr, m)),
            Step::Tx(m) => feed_line(&mut s, &tx_line(t0 + dt, "20m", "FT8", m)),
            Step::Logged(call) => feed_adif(&mut s, &logged(t0 + dt, call, "20m", "FT8")),
        }
    }
    feed_line(&mut s, &tx_line(t0 + 270, "20m", "FT8", "QL1XYZ W9XYZ EN52"));
    records_json(s.tick(t0 + 5000))
}

fn evening_from_udp(t0: u64, arrival: u64) -> Vec<Value> {
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    s.feed(t0 - 5, &status(StatusFields::default()));
    for (dt, step) in &EVENING {
        match step {
            Step::Decode(snr, m) => s.feed(t0 + dt + arrival, &udp_decode(t0 + dt, *snr, m)),
            Step::Tx(m) => {
                s.feed(t0 + dt, &tx_status(true, m));
                s.feed(t0 + dt + 13, &tx_status(false, m));
            }
            Step::Logged(call) => s.feed(t0 + dt + 1, &qso_logged(t0 + dt, call, 14_074_000, "FT8", "", t0 + 15)),
        }
    }
    s.feed(t0 + 270, &tx_status(true, "QL1XYZ W9XYZ EN52"));
    records_json(s.tick(t0 + 5000))
}

#[test]
fn the_files_and_udp_on_the_slot_clock_make_the_same_records_whenever_a_decode_arrives() {
    let t0 = T0 + 7200;
    let files = evening_from_files(t0);
    assert_eq!(files.len(), 3, "{files:?}");
    for arrival in 11..=15 {
        assert_eq!(evening_from_udp(t0, arrival), files, "decodes arriving {arrival} s after their slot");
    }
}

// The decoder's marks (owner, 2026-12-13). WSJT-X writes a decode's message in 37 columns
// of ALL.TXT, with `?` in the 37th for low confidence and the a-priori mark, "a1" to "a7",
// after it. Neither is part of the message: an RR73, RRR or 73 so marked ends the contact as
// the plain one does, from ALL.TXT, from JTDX's file and over UDP.

/// A contact I (Q0AAA) make with Q0BBB, whose last decode is `last`, through WSJT-X's
/// ALL.TXT. `last` is the line's text after the audio frequency, as written.
fn ended_in_files(t: u64, me: &str, them: &str, last: &str) -> Vec<Value> {
    let mut s = Session::new("companion/0.1");
    s.set_my_station(me, "EN52wa");
    feed_line(&mut s, &tx_line(t, "20m", "FT8", &format!("{them} {me} EN52")));
    feed_line(&mut s, &tx_line(t + 30, "20m", "FT8", &format!("{them} {me} R-12")));
    feed_line(&mut s, &rx(t + 45, "20m", "FT8", -9, last));
    records_json(s.tick(t + 5000))
}

/// The same contact through JTDX's ALL.TXT: the message in 26 columns, then JTDX's mark.
fn ended_in_jtdx(t: u64, last: &str, mark: &str) -> Vec<Value> {
    let mut s = Session::new("companion/0.1");
    s.set_my_station("Q0AAA", "EN52wa");
    let mut j = JtdxAllTxt::new();
    let lines = [
        (format!("{}_{}  14.074 MHz  FT8 JTDX v2.2.159\n", stamp(t - 30).1, stamp(t - 30).2), t - 30),
        (format!("{}_{}.120(0)  Transmitting 14.074 MHz + 1500Hz  FT8:  Q0BBB Q0AAA EN52\n", stamp(t).1, stamp(t).2), t + 1),
        (format!("{}_{}.120(0)  Transmitting 14.074 MHz + 1500Hz  FT8:  Q0BBB Q0AAA R-12\n", stamp(t + 30).1, stamp(t + 30).2), t + 31),
        (format!("{}_{}  -9  0.1 1234 ~ {last:<26}{mark}\n", stamp(t + 45).1, stamp(t + 45).2), t + 59),
    ];
    for (line, read_at) in lines {
        if let Some(l) = j.read(line.as_bytes(), read_at).unwrap_or_else(|e| panic!("{e:?}: {line:?}")) {
            s.feed_line(&l);
        }
    }
    records_json(s.tick(t + 5000))
}

/// The same contact over UDP, the last decode's message being `last`.
fn ended_over_udp(t: u64, me: &str, them: &str, last: &str) -> Vec<Value> {
    let st = |on: bool, text: &str| {
        status(StatusFields { dx_call: them, tx_enabled: true, transmitting: on, tx_message: Some(text), de_call: me, ..Default::default() })
    };
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    s.feed(t - 5, &status(StatusFields { de_call: me, ..Default::default() }));
    for (dt, m) in [(0, format!("{them} {me} EN52")), (30, format!("{them} {me} R-12"))] {
        s.feed(t + dt, &st(true, &m));
        s.feed(t + dt + 13, &st(false, &m));
    }
    s.feed(t + 59, &udp_decode(t + 45, -9, last));
    records_json(s.tick(t + 5000))
}

/// A message as WSJT-X 2.x and 3.x write it into ALL.TXT (decoder.f90, `a37,1x,a2`).
fn wsjtx_marked(message: &str, low: bool, ap: &str) -> String {
    let mut field = format!("{message:<37}");
    if low {
        field.replace_range(36..37, "?");
    }
    format!("{field} {ap}")
}

#[test]
fn an_ending_the_decoder_marked_in_all_txt_ends_the_contact_as_the_plain_one_does() {
    let t = T0 + 3600;
    for end in ["RR73", "RRR", "73"] {
        let message = format!("Q0AAA Q0BBB {end}");
        let plain = ended_in_files(t, "Q0AAA", "Q0BBB", &message);
        assert_eq!((plain.len(), &plain[0]["ok"]), (1, &Value::Bool(true)), "{message:?}");
        for (low, ap) in [(false, "a1"), (false, "a7"), (true, ""), (true, "a3")] {
            let line = wsjtx_marked(&message, low, ap);
            assert_eq!(ended_in_files(t, "Q0AAA", "Q0BBB", &line), plain, "files, {line:?}");
        }
    }
}

#[test]
fn an_ending_the_decoder_marked_over_udp_ends_the_contact_as_in_the_files() {
    let t = T0 + 3600;
    for end in ["RR73", "RRR", "73"] {
        let message = format!("Q0AAA Q0BBB {end}");
        let plain = ended_in_files(t, "Q0AAA", "Q0BBB", &message);
        assert_eq!(ended_over_udp(t, "Q0AAA", "Q0BBB", &message), plain, "UDP, {message:?}");
        // Should WSJT-X ever send the marks over UDP, they are read as in the file.
        for (low, ap) in [(false, "a1"), (true, ""), (true, "a7")] {
            let text = wsjtx_marked(&message, low, ap);
            let text = text.trim_end();
            assert_eq!(ended_over_udp(t, "Q0AAA", "Q0BBB", text), plain, "UDP, {text:?}");
        }
    }
}

#[test]
fn an_ending_jtdx_marked_ends_the_contact_as_the_plain_one_does() {
    let t = T0 + 3600;
    for end in ["RR73", "RRR", "73"] {
        let message = format!("Q0AAA Q0BBB {end}");
        let plain = ended_in_files(t, "Q0AAA", "Q0BBB", &message);
        for mark in ["", "*", "^", ".", "?"] {
            assert_eq!(ended_in_jtdx(t, &message, mark), plain, "JTDX, {message:?} {mark:?}");
        }
    }
}

#[test]
fn a_question_mark_in_free_text_is_text_and_ends_nothing() {
    let t = T0 + 3600;
    // Free text of 13 characters or fewer, which without its `?` would read as an ending.
    assert_eq!(ended_in_files(t, "Q0A", "Q0B", "Q0A Q0B 73")[0]["ok"], Value::Bool(true));
    for text in ["Q0A Q0B 73 ?", "Q0A Q0B RRR?"] {
        let padded = wsjtx_marked(text, false, "");
        for (how, got) in [
            ("files", ended_in_files(t, "Q0A", "Q0B", text)),
            ("files, padded", ended_in_files(t, "Q0A", "Q0B", &padded)),
            ("UDP", ended_over_udp(t, "Q0A", "Q0B", text)),
        ] {
            assert_eq!((got.len(), &got[0]["ok"]), (1, &Value::Bool(false)), "{how}, {text:?}");
        }
    }
}

// JTDX: the same evening, as JTDX writes it.

/// The evening through JTDX's ALL.TXT. `all_decodes` is JTDX's "decoded messages" setting
/// (WriteDecodedALLTXT); off, it writes only decodes whose text holds my callsign.
fn evening_from_jtdx(t0: u64, all_decodes: bool) -> Vec<Value> {
    let mut s = session();
    let mut j = JtdxAllTxt::new();
    let mut feed = |s: &mut Session, line: String, read_at: u64| {
        if let Some(l) = j.read(line.as_bytes(), read_at).unwrap_or_else(|e| panic!("{e:?}: {line:?}")) {
            s.feed_line(&l);
        }
    };
    let tx = |t: u64, m: &str| format!("{}_{}.120(0)  Transmitting 14.074 MHz + 1500Hz  FT8:  {m:<37}\n", stamp(t).1, stamp(t).2);
    feed(&mut s, format!("{}_{}  14.074 MHz  FT8 JTDX v2.2.159\n", stamp(t0 - 30).1, stamp(t0 - 30).2), t0 - 30);
    for (dt, step) in &EVENING {
        let at = t0 + dt;
        match step {
            Step::Decode(snr, m) if all_decodes || m.contains("W9XYZ") => {
                let line = format!("{}_{}{snr:>4}{:>5.1}{:>5} ~ {m:<26}", stamp(at + 14).1, stamp(at).2, 0.1, 1234);
                feed(&mut s, format!("{}\n", line.trim_end()), at + 14)
            }
            Step::Decode(..) => {}
            Step::Tx(m) => feed(&mut s, tx(at, m), at + 1),
            Step::Logged(call) => feed_adif(&mut s, &logged(at, call, "20m", "FT8")),
        }
    }
    feed(&mut s, tx(t0 + 270, "QL1XYZ W9XYZ EN52"), t0 + 271);
    records_json(s.tick(t0 + 5000))
}

#[test]
fn jtdxs_files_make_the_same_records_as_wsjtxs() {
    let t0 = T0 + 7200;
    assert_eq!(evening_from_jtdx(t0, true), evening_from_files(t0));
}

#[test]
fn jtdx_writing_only_decodes_with_my_call_loses_the_signal_report_of_a_station_i_call_first() {
    let t0 = T0 + 7200;
    let all = evening_from_jtdx(t0, true);
    let mine = evening_from_jtdx(t0, false);
    assert_eq!(all.len(), mine.len());
    for (a, m) in all.iter().zip(&mine) {
        let mut a = a.clone();
        if a["dx"] == "K1ABC" {
            // Heard calling CQ, then called by me: that CQ is not written.
            assert_eq!((&a["snr"], &a["snrAge"], &m["snr"]), (&Value::from(-12), &Value::from(2), &Value::Null));
            a["snr"] = Value::Null;
            a["snrAge"] = Value::Null;
        }
        assert_eq!(&a, m, "everything else, init and ok included, is the same");
    }
}

// Every rule case in examples/v0/cases, written as the lines WSJT-X would put in its files.

/// Cases the files cannot express, each with the reason.
const NOT_IN_FILES: [(&str, &str); 6] = [
    ("20-score-reply-180-seconds.json", "two transmissions one second apart, in one slot"),
    ("21-no-score-reply.json", "a band-change click, which no file records"),
    ("22-band-change-followed.json", "a band-change click"),
    ("23-band-change-late-decode.json", "a band-change click"),
    ("24-click-on-a-station-just-heard.json", "a band-change click"),
    ("26-the-base-callsign.json", "a twelve-character callsign, longer than an FT8 message can carry"),
];

fn text<'a>(e: &'a Value, key: &str) -> &'a str {
    e[key].as_str().unwrap_or_else(|| panic!("{key} must be text in {e}"))
}

/// Plays one case through the files. Returns what went wrong, or nothing.
fn play(case: &Value) -> Result<(), String> {
    let me = &case["station"];
    let (call, locator) = (text(me, "call"), text(me, "locator"));
    let mut s = Session::new(text(me, "app"));
    s.set_my_station(call, locator);
    let mut replies = Vec::new();
    for e in case["events"].as_array().expect("events") {
        let t = T0 + e["t"].as_u64().expect("t");
        let snr = e["snr"].as_i64().unwrap_or(0) as i32;
        match text(e, "event") {
            "cq" => feed_line(&mut s, &tx_line(t, "20m", "FT8", &format!("CQ {call} {locator}"))),
            "tx" => {
                let to = text(e, "to");
                match e.get("score") {
                    Some(sc) => s.set_score(to, Score { p: sc["p"].as_f64().unwrap() as f32, shown: sc["shown"].as_bool().unwrap() }),
                    None => s.forget_score(to),
                }
                feed_line(&mut s, &tx_line(t, text(e, "band"), text(e, "mode"), &format!("{to} {call} {locator}")))
            }
            "decode" => {
                let from = text(e, "from");
                let message = if e["toMe"].as_bool().unwrap() { format!("{call} {from} -10") } else { format!("CQ {from} FN42") };
                feed_line(&mut s, &rx(t - 13, text(e, "band"), "FT8", snr, &message))
            }
            "signOff" => feed_line(&mut s, &rx(t - 13, text(e, "band"), text(e, "mode"), snr, &format!("{call} {} RR73", text(e, "from")))),
            "logged" => feed_adif(&mut s, &logged(t, text(e, "call"), text(e, "band"), text(e, "mode"))),
            "scoreReply" => replies.push(t),
            "tick" => {
                let got: Vec<Value> = records_json(s.tick(t).into_iter().filter(|r| has_fresh_reply(r, &replies)).collect())
                    .into_iter()
                    .map(|mut r| {
                        r["t"] = Value::from(r["t"].as_u64().unwrap() - T0);
                        r
                    })
                    .collect();
                if Value::Array(got.clone()) != e["expect"] {
                    return Err(format!("tick at {}: expected {}, got {}", t - T0, e["expect"], Value::Array(got)));
                }
            }
            other => return Err(format!("no file line for event {other}")),
        }
    }
    Ok(())
}

#[test]
fn every_rule_case_the_files_can_express_gives_exactly_the_records_it_expects() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/v0/cases");
    let mut names: Vec<String> = fs::read_dir(&dir).expect("examples/v0/cases").map(|f| f.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    assert!(names.len() >= 20, "the cases are missing from {}", dir.display());
    for (name, _) in NOT_IN_FILES {
        assert!(names.iter().any(|n| n == name), "{name} is listed as set aside but no longer exists");
    }
    let played: Vec<&String> = names.iter().filter(|n| !NOT_IN_FILES.iter().any(|(skip, _)| skip == n)).collect();
    assert!(played.len() >= 20);
    let failed: Vec<String> = played
        .iter()
        .filter_map(|name| {
            let case: Value = serde_json::from_str(&fs::read_to_string(dir.join(name)).unwrap()).unwrap();
            play(&case).err().map(|why| format!("{name}: {why}"))
        })
        .collect();
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

// The authority rule (owner, 2026-12-09): while the files are the source, UDP gives only the
// station picked and not yet called, for the display, and never feeds the rules.

#[test]
fn a_datagram_noted_only_for_the_station_picked_feeds_no_rule() {
    let mut s = session();
    feed_line(&mut s, &rx(T0, "20m", "FT8", -12, "CQ K1ABC FN42"));
    s.note_picked(&tx_status(false, "K1ABC W9XYZ EN52"));
    assert_eq!(s.calling(), Some("K1ABC".to_string()));
    for on in [true, false, true, false] {
        s.note_picked(&tx_status(on, "K1ABC W9XYZ EN52"));
    }
    s.note_picked(&udp_decode(T0 + 15, -3, "CQ QL1XYZ JO62"));
    s.note_picked(&qso_logged(T0 + 75, "K1ABC", 14_074_000, "FT8", "", T0 + 15));
    assert_eq!(s.recent_calls(T0 + 30), ["K1ABC"], "a UDP decode is not a decode here");
    assert!(s.tick(T0 + 2000).is_empty());
    s.note_picked(&tx_status(false, "CQ W9XYZ EN52"));
    assert_eq!(s.calling(), None);
}

#[test]
fn across_a_change_of_source_a_slot_holds_at_most_one_transmission() {
    let mut s = session();
    s.set_slot_clock(true);
    s.feed(T0, &status(StatusFields::default()));
    // UDP reports the slot at T0 + 15, then the files take over and report it again.
    s.feed(T0 + 15, &tx_status(true, "K1ABC W9XYZ EN52"));
    s.feed(T0 + 28, &tx_status(false, "K1ABC W9XYZ EN52"));
    feed_line(&mut s, &tx_line(T0 + 15, "20m", "FT8", "K1ABC W9XYZ EN52"));
    // The files report the slot at T0 + 45, then UDP takes over and reports it again.
    feed_line(&mut s, &tx_line(T0 + 45, "20m", "FT8", "K1ABC W9XYZ EN52"));
    s.feed(T0 + 45, &tx_status(true, "K1ABC W9XYZ EN52"));
    s.feed(T0 + 58, &tx_status(false, "K1ABC W9XYZ EN52"));
    let out = s.tick(T0 + 2000);
    assert_eq!((call_record(&out).t, call_record(&out).ntx), (T0 + 15, 2));
}

#[test]
fn on_udp_alone_a_halt_and_re_key_in_one_slot_still_counts_twice_as_before() {
    let mut s = session();
    s.set_slot_clock(true);
    s.feed(T0, &status(StatusFields::default()));
    for (dt, on) in [(15, true), (18, false), (20, true), (28, false)] {
        s.feed(T0 + dt, &tx_status(on, "K1ABC W9XYZ EN52"));
    }
    let out = s.tick(T0 + 2000);
    assert_eq!(call_record(&out).ntx, 2);
}

// A file replaced by a copy of itself is read again from its start (review M5): no slot of the
// last 300 s holds a second transmission, from either source.

#[test]
fn a_transmission_read_again_for_an_earlier_slot_is_not_counted_again() {
    let mut s = session();
    s.set_slot_clock(true);
    for dt in [15, 45, 75] {
        feed_line(&mut s, &tx_line(T0 + dt, "20m", "FT8", "K1ABC W9XYZ EN52"));
    }
    // ALL.TXT replaced by a copy of itself: the same lines again.
    for dt in [15, 45, 75] {
        feed_line(&mut s, &tx_line(T0 + dt, "20m", "FT8", "K1ABC W9XYZ EN52"));
    }
    // And UDP reporting an earlier slot the files already gave.
    s.feed(T0 + 44, &status(StatusFields::default()));
    s.feed(T0 + 45, &tx_status(true, "K1ABC W9XYZ EN52"));
    s.feed(T0 + 58, &tx_status(false, "K1ABC W9XYZ EN52"));
    let out = s.tick(T0 + 2000);
    assert_eq!(call_record(&out).ntx, 3);
}

// My own transmissions say whose station this is (proposal section 5).

#[test]
fn transmissions_under_a_call_unlike_the_settings_make_no_record_and_say_which() {
    let mut s = session();
    let t = T0 + 3600;
    feed_line(&mut s, &rx(t, "20m", "FT8", -12, "CQ K1ABC FN42"));
    for dt in [15, 45] {
        feed_line(&mut s, &tx_line(t + dt, "20m", "FT8", "K1ABC Q0CALL EN52"));
    }
    assert_eq!(s.other_call(), Some("Q0CALL".to_string()));
    assert!(s.tick(t + 2000).is_empty(), "no record under the settings' call");
    // The settings are put right: records again.
    s.set_my_station("Q0CALL", "EN52");
    for dt in [2015, 2045] {
        feed_line(&mut s, &tx_line(t + dt, "20m", "FT8", "K1ABC Q0CALL EN52"));
    }
    assert_eq!(s.other_call(), None);
    let out = s.tick(t + 4000);
    assert_eq!((call_record(&out).call.as_str(), call_record(&out).ntx), ("Q0CALL", 2));
}

#[test]
fn an_attempt_under_my_call_that_ends_after_a_transmission_under_another_gives_no_record() {
    let mut s = session();
    let t = T0 + 3600;
    feed_line(&mut s, &rx(t, "20m", "FT8", -12, "CQ K1ABC FN42"));
    for dt in [15, 45] {
        feed_line(&mut s, &tx_line(t + dt, "20m", "FT8", "K1ABC W9XYZ EN52"));
    }
    // Before the attempt ends, a transmission under another call.
    feed_line(&mut s, &tx_line(t + 75, "20m", "FT8", "QL1XYZ Q0CALL EN52"));
    assert_eq!(s.other_call(), Some("Q0CALL".to_string()));
    assert!(s.tick(t + 2000).is_empty(), "the attempt under W9XYZ ended while the call was in doubt");
}

// With no station from the settings file (review H2), a Status noted for the pick gives it.

#[test]
fn with_no_station_from_the_settings_a_status_beside_the_files_gives_it() {
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    s.note_picked(&status(StatusFields::default()));
    assert_eq!(s.station(), Some(("W9XYZ".to_string(), "EN52".to_string(), "20m", "FT8".to_string())));
    let t = T0 + 3600;
    feed_line(&mut s, &rx(t, "20m", "FT8", -12, "CQ K1ABC FN42"));
    for dt in [15, 45] {
        feed_line(&mut s, &tx_line(t + dt, "20m", "FT8", "K1ABC W9XYZ EN52"));
    }
    let out = s.tick(t + 2000);
    let c = call_record(&out);
    assert_eq!((c.call.as_str(), c.me.as_str(), c.app.as_str(), c.ntx), ("W9XYZ", "EN52", "companion/0.1", 2));
}

// A decode played back from a recording arrives as if live, timed by a slot long gone
// (review L4): it is placed at its arrival, as in 0.2.x, not in the past.

#[test]
fn a_decode_timed_far_from_its_arrival_is_placed_at_its_arrival() {
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    let now = T0 + 3600;
    s.feed(now - 10, &status(StatusFields::default()));
    s.feed(now, &udp_decode(T0 + 600, -12, "CQ K1ABC FN42"));
    assert_eq!(s.recent_calls(now + 299), ["K1ABC"]);
}

// One played back from later in the day (second review M1) is not placed hours ahead.

#[test]
fn a_decode_timed_hours_after_its_arrival_is_placed_at_its_arrival() {
    let mut s = Session::new("companion/0.1");
    s.set_slot_clock(true);
    let now = T0 + 3600;
    s.feed(now - 10, &status(StatusFields::default()));
    s.feed(now, &udp_decode(T0 + 3600 + 6 * 3600, -12, "CQ K1ABC FN42"));
    assert_eq!(s.recent_calls(now + 299), ["K1ABC"]);
    assert!(s.recent_calls(now + 3 * 3600).is_empty());
}

// FT4 slots start on half seconds (review L8): ALL.TXT's whole second and UDP's time of day,
// cut to the second, place a decode alike.

#[test]
fn an_ft4_decode_on_a_half_second_is_placed_alike_from_both_sources() {
    let ft4 = || StatusFields { dial_hz: 14_080_000, mode: "FT4", ..Default::default() };
    let slot = T0 + 7; // the slot starts at T0 + 7.5
    let mut files = session();
    feed_line(&mut files, &rx(slot, "20m", "FT4", -3, "CQ K1ABC FN42"));
    let mut udp = Session::new("companion/0.1");
    udp.set_slot_clock(true);
    udp.feed(slot + 6, &status(ft4()));
    let mut p = Packet::new(2);
    p.bool(true).u32(((slot % 86_400) * 1000 + 500) as u32).i32(-3).f64(0.3).u32(1234).str("+").str("CQ K1ABC FN42").bool(false).bool(false);
    udp.feed(slot + 6, &p.0);
    for now in [slot + 6 + 300, slot + 6 + 301] {
        assert_eq!(udp.recent_calls(now), files.recent_calls(now), "at {now}");
    }
}
