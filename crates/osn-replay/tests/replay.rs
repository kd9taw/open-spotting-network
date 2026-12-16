//! The promises of the past-calls replay (decision 212), on a made-up ALL.TXT of three days
//! that crosses two midnights (callsigns Q0...):
//!
//! 1. The file through the live `Session` and the same file as stored history parts through
//!    the adapter give the same call records.
//! 2. The native and WebAssembly builds give the same output: this test holds the native
//!    output to `tests/fixtures/calls.json`, and `check-wasm.mjs` holds the .wasm to the same
//!    file. `OSN_REPLAY_BLESS=1 cargo test -p osn-replay` writes both fixtures again.
//! 3. A day at a time (30 minutes before, 15 after) gives what one pass over everything gives.

use osn_outcome::{CallRecord, Init, Record};
use osn_replay::{day_calls, day_json, read_parts, replay};
use osn_wsjtx::{day_parts, parse_all_txt_line, GridBook, HistoryDays, HistoryLine, HistoryReader, Session, Today};
use serde_json::{json, Value};

const DAY: u64 = 86_400;
/// 2023-10-01 00:00:00 UTC.
const D0: u64 = 1_696_118_400;
const ME: Today = Today { call: "Q0AAA", grid: "FN31" };
const APP: &str = "osn-replay-test";
/// Later than anything in the file.
const END: u64 = D0 + 10 * DAY;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    /// A made-up callsign: `prefix` and two letters.
    fn call(&mut self, prefix: &str) -> String {
        let l = |n: u64| char::from(b'A' + n as u8);
        format!("{prefix}{}{}", l(self.below(26)), l(self.below(26)))
    }
}

/// `yyMMdd_hhmmss`, as ALL.TXT stamps a line.
fn stamp(t: u64) -> String {
    let days = (t / DAY) as i64;
    let s = t % DAY;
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
    format!("{:02}{m:02}{d:02}_{:02}{:02}{:02}", y % 100, s / 3600, s % 3600 / 60, s % 60)
}

/// One pair of slots of a scripted exchange: what reaches me in the slot I listen in, and what
/// I send in the next. A second `Tx` line in the same slot is a message changed mid-slot.
type Pair = (Option<String>, Vec<String>);

/// One scripted exchange, chosen at random.
fn scenario(rng: &mut Rng, last_dx: &mut String) -> Vec<Pair> {
    let me = ME.call;
    // Now and then the station called last, again: within 30 minutes it is the same call.
    let dx = if !last_dx.is_empty() && rng.below(4) == 0 { last_dx.clone() } else { rng.call("Q0C") };
    *last_dx = dx.clone();
    let p = |rx: Option<String>, tx: &[String]| (rx, tx.to_vec());
    let call = format!("{dx} {me} FN31");
    let cq_heard = Some(format!("CQ {dx} FN42"));
    match rng.below(6) {
        // A contact: called until answered, reports, their RR73, RRR or 73.
        0 | 1 => {
            let mut out = vec![p(cq_heard, std::slice::from_ref(&call))];
            for _ in 0..rng.below(3) {
                out.push(p(None, std::slice::from_ref(&call)));
            }
            let mut report = vec![format!("{dx} {me} R-08")];
            if rng.below(4) == 0 {
                report.push(format!("{dx} {me} RR73"));
            }
            out.push(p(Some(format!("{me} {dx} -12")), &report));
            let end = ["RR73", "RRR", "73"][rng.below(3) as usize];
            out.push(p(Some(format!("{me} {dx} {end}")), &[format!("{dx} {me} 73")]));
            out
        }
        // Called and never answered.
        2 => (0..2 + rng.below(5)).map(|i| p(if i == 0 { cq_heard.clone() } else { None }, std::slice::from_ref(&call))).collect(),
        // Answered, and their final message never decoded.
        3 => vec![
            p(cq_heard, std::slice::from_ref(&call)),
            p(Some(format!("{me} {dx} -12")), &[format!("{dx} {me} R-08")]),
            p(None, &[format!("{dx} {me} R-08")]),
            p(None, &[format!("{dx} {me} R-08")]),
        ],
        // My CQ, answered: I send them a report and RR73, their 73 ends it.
        4 => {
            let them = rng.call("Q0D");
            let mut out: Vec<Pair> = (0..1 + rng.below(3)).map(|_| p(None, &[format!("CQ {me} FN31")])).collect();
            out.push(p(Some(format!("{me} {them} FN20")), &[format!("{them} {me} -10")]));
            out.push(p(Some(format!("{me} {them} R-14")), &[format!("{them} {me} RR73")]));
            out.push(p(Some(format!("{me} {them} 73")), &[]));
            out
        }
        // Called once: too few transmissions for a record.
        _ => vec![p(cq_heard, &[call])],
    }
}

/// Decodes of other stations, none of them to me.
fn background(rng: &mut Rng) -> String {
    let (a, b) = (rng.call("Q0B"), rng.call("Q0B"));
    match rng.below(3) {
        0 => format!("CQ {a} EM12"),
        1 => format!("{a} {b} -07"),
        _ => format!("{a} {b} RR73"),
    }
}

/// The made-up ALL.TXT, line by line, in time order.
fn all_txt() -> Vec<String> {
    let mut rng = Rng(212);
    let mut out = Vec::new();
    // Start (seconds after D0), minutes, dial, mode. The 23:40 windows cross midnight.
    let mut windows = Vec::new();
    for d in 0..3 {
        windows.push((d * DAY + 12 * 3600, 30, "14.074", "FT8"));
        if d == 1 {
            windows.push((d * DAY + 18 * 3600, 15, "14.080", "FT4"));
        }
        windows.push((d * DAY + 23 * 3600 + 40 * 60, 40, "7.074", "FT8"));
    }
    for (start, minutes, dial, mode) in windows {
        let period_half: u64 = if mode == "FT4" { 15 } else { 30 };
        let pairs = minutes * 120 / period_half / 2;
        let mut script: Vec<Pair> = Vec::new();
        let mut last_dx = String::new();
        for k in 0..pairs {
            // Across each midnight, a station called from 23:58:45 to 00:01:15 and never
            // answering: one call, which only a day that reads back before midnight sees whole.
            if (D0 + start + k * period_half) % DAY == DAY - 90 {
                let dx = rng.call("Q0E");
                script = (0..6).map(|_| (None, vec![format!("{dx} {} FN31", ME.call)])).collect();
            }
            if script.is_empty() {
                script = (0..rng.below(3)).map(|_| (None, Vec::new())).collect();
                script.extend(scenario(&mut rng, &mut last_dx));
                script.reverse();
            }
            let (rx, tx) = script.pop().expect("refilled");
            let listen = ((D0 + start) * 2 + 2 * k * period_half) / 2;
            // An FT4 transmission in a slot starting on the half second is stamped the second
            // after: `day_parts` puts one stamped the second before in the slot before it,
            // where live `Session` does not (found 2026-12-16, left for the Companion step).
            let send = ((D0 + start) * 2 + (2 * k + 1) * period_half).div_ceil(2);
            let mut heard: Vec<String> = (0..1 + rng.below(2)).map(|_| background(&mut rng)).collect();
            heard.extend(rx);
            for (i, msg) in heard.iter().enumerate() {
                let snr = rng.below(30) as i32 - 24;
                out.push(format!("{}{dial:>10} Rx {mode:<6}{snr:>4}  0.1 {:>4} {msg}", stamp(listen), 400 + 300 * i));
            }
            for (i, msg) in tx.iter().enumerate() {
                out.push(format!("{}{dial:>10} Tx {mode:<6}   0  0.0 1500 {msg}", stamp(send + 3 * i as u64)));
            }
        }
    }
    out
}

/// The live path: each line fed to `Session` as the Companion reads ALL.TXT.
fn live(lines: &[String]) -> Vec<CallRecord> {
    let mut s = Session::new(APP);
    s.set_my_station(ME.call, ME.grid);
    let mut out = Vec::new();
    for l in lines {
        let line = parse_all_txt_line(format!("{l}\n").as_bytes()).unwrap_or_else(|e| panic!("{e:?}: {l}"));
        let (osn_wsjtx::AllTxtLine::Rx { slot_start: t, .. } | osn_wsjtx::AllTxtLine::Tx { t, .. }) = &line;
        out.extend(s.tick(*t));
        s.feed_line(&line);
    }
    out.extend(s.tick(END));
    calls(out)
}

fn calls(records: Vec<Record>) -> Vec<CallRecord> {
    let mut out: Vec<CallRecord> = records.into_iter().filter_map(|r| if let Record::Call(c) = r { Some(c) } else { None }).collect();
    sorted(&mut out);
    out
}

fn sorted(c: &mut [CallRecord]) {
    c.sort_by(|a, b| (a.t, &a.band, &a.mode, &a.dx).cmp(&(b.t, &b.band, &b.mode, &b.dx)));
}

/// The history path: the file as the Companion's day parts, each line a stored batch. A
/// transmitting slot carries the text of its first `Tx` line (decision 202), as the next
/// Companion sends it; today's builds the parts without it, so it is added here.
fn parts_text(lines: &[String]) -> String {
    let mut reader = HistoryReader::new();
    let mut days = HistoryDays::new();
    let mut book = GridBook::new();
    for l in lines {
        for h in reader.read(format!("{l}\n").as_bytes()) {
            if let HistoryLine::Tx(x) = &h {
                book.add(x);
            }
            days.add(h);
        }
    }
    let mut text = String::new();
    for day in days.finish(ME.call) {
        let mut sent = std::collections::HashMap::new();
        for x in &day.tx {
            let period = if x.mode == "FT4" { 15 } else { 30 };
            sent.entry(2 * x.t / period * period).or_insert(x.message.clone());
        }
        for part in day_parts(&day, &book, ME, APP, u64::MAX) {
            for b in &part.batches {
                let mut v = serde_json::to_value(b).unwrap();
                for s in v["slots"].as_array_mut().unwrap() {
                    if s["tx"] == json!(true) {
                        let half = (s["t"].as_f64().unwrap() * 2.0) as u64;
                        s["msg"] = json!(sent[&half].trim());
                    }
                }
                text.push_str(&v.to_string());
                text.push('\n');
            }
        }
    }
    text
}

#[test]
fn the_file_through_live_session_and_its_parts_through_the_adapter_give_the_same_calls() {
    let lines = all_txt();
    let mut live = live(&lines);
    // The one difference, stated in the crate: a transmission is timed at its slot's start, to
    // the second below. An FT4 slot that starts on the half second has its `Tx` line stamped
    // the second after, so live times that call, and the age of its dB, one second later.
    let mut moved = 0;
    for c in &mut live {
        if c.mode == "FT4" && (2 * c.t - 1) % 15 == 0 {
            c.t -= 1;
            c.snr_age = c.snr_age.map(|a| a - 1);
            moved += 1;
        }
    }
    assert!(moved > 0);
    let mut via = replay(&read_parts(&parts_text(&lines)).unwrap(), APP, END);
    sorted(&mut via);
    // The file is worth testing on: contacts, calls without one, and both who-started-its.
    assert!(live.len() >= 40, "{} calls", live.len());
    assert!(live.iter().any(|c| c.ok) && live.iter().any(|c| !c.ok));
    assert!(live.iter().any(|c| c.init == Init::Me) && live.iter().any(|c| c.init != Init::Me));
    assert!(live.iter().any(|c| c.mode == "FT4"));
    assert_eq!(via.len(), live.len());
    for (a, b) in via.iter().zip(&live) {
        assert_eq!(a, b);
    }
}

#[test]
fn a_day_at_a_time_gives_what_one_pass_gives() {
    let slots = read_parts(&parts_text(&all_txt())).unwrap();
    let mut whole = replay(&slots, APP, END);
    sorted(&mut whole);
    let mut by_day = Vec::new();
    for d in D0 / DAY - 1..D0 / DAY + 4 {
        by_day.extend(day_calls(&slots, APP, d * DAY, (d + 1) * DAY));
    }
    sorted(&mut by_day);
    // Calls that began in the last 15 minutes of a day are in the file.
    assert!(whole.iter().filter(|c| c.t % DAY >= DAY - 900).count() >= 4);
    assert_eq!(by_day.len(), whole.len());
    for (a, b) in by_day.iter().zip(&whole) {
        assert_eq!(a, b);
    }
}

/// The days of the fixture, and the whole of it as one pass.
fn cases() -> Vec<(u64, u64)> {
    let mut c: Vec<(u64, u64)> = (D0 / DAY - 1..D0 / DAY + 4).map(|d| (d * DAY, (d + 1) * DAY)).collect();
    c.push((D0 - DAY, D0 + 5 * DAY));
    c
}

#[test]
fn the_native_build_gives_the_output_the_wasm_build_is_held_to() {
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");
    let text = parts_text(&all_txt());
    let got: Vec<Value> = cases().into_iter().map(|(from, to)| json!({ "from": from, "to": to, "out": day_json(&text, from, to) })).collect();
    let got = serde_json::to_string_pretty(&got).unwrap() + "\n";
    if std::env::var_os("OSN_REPLAY_BLESS").is_some() {
        std::fs::write(format!("{dir}/parts.jsonl"), &text).unwrap();
        std::fs::write(format!("{dir}/calls.json"), &got).unwrap();
    }
    assert_eq!(std::fs::read_to_string(format!("{dir}/parts.jsonl")).unwrap(), text, "parts.jsonl is out of date");
    assert_eq!(std::fs::read_to_string(format!("{dir}/calls.json")).unwrap(), got, "calls.json is out of date");
    // Each day's output is the day's calls, and the whole range the one pass.
    let whole: Value = serde_json::from_str(&day_json(&text, D0 - DAY, D0 + 5 * DAY)).unwrap();
    assert!(whole["calls"].as_array().unwrap().len() >= 40);
    let sum: usize = cases()[..5].iter().map(|&(f, t)| serde_json::from_str::<Value>(&day_json(&text, f, t)).unwrap()["calls"].as_array().unwrap().len()).sum();
    assert_eq!(sum, whole["calls"].as_array().unwrap().len());
}

#[test]
fn unreadable_history_is_an_error_not_an_empty_day() {
    let out: Value = serde_json::from_str(&day_json("{\"call\":\"Q0AAA\"\n", D0, D0 + DAY)).unwrap();
    assert!(out["error"].as_str().unwrap().contains("line 1"), "{out}");
    assert!(out.get("calls").is_none());
    let out: Value = serde_json::from_str(&day_json("", D0, D0 + DAY)).unwrap();
    assert_eq!(out, json!({ "calls": [] }));
}
