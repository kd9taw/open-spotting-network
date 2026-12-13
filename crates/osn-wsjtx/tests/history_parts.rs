//! The history upload's day parts (decisions 165 and 167 e): a UTC day of ALL.TXT turned into
//! `heard` batches marked `hist`, under the callsign and locator the day's own transmissions
//! show; today's settings for a day with none, marked so; a day under another callsign
//! flagged to be skipped unless the operator ticks it; nothing from the moment live `heard`
//! began.

use osn_outcome::heard::HistoryBatch;
use osn_wsjtx::{day_parts, DayPart, GridBook, HistoryDay, HistoryDays, HistoryLine, HistoryReader, Today};
use serde_json::{json, Value};

/// 2023-10-01 00:00:00 UTC.
const D0: u64 = 1_696_118_400;
const TODAY: Today = Today { call: "Q0AAA", grid: "FN31" };
const APP: &str = "OSN Companion 0.4.0";

/// A WSJT-X 2.x decode line at `hhmmss` on 2023-10-01 (or `yymmdd`), 20 m FT8.
fn rx(day: &str, hhmmss: &str, msg: &str) -> String {
    format!("{day}_{hhmmss}    14.074 Rx FT8    -12  0.3 1234 {msg}")
}
fn tx(day: &str, hhmmss: &str, msg: &str) -> String {
    format!("{day}_{hhmmss}    14.074 Tx FT8      0  0.0 1500 {msg}")
}

fn lines(text: &[String]) -> Vec<HistoryLine> {
    let mut r = HistoryReader::new();
    text.iter().filter_map(|l| r.read(format!("{l}\n").as_bytes())).collect()
}

/// The days the lines make, and a grid book of every transmission in them.
fn days(text: &[String]) -> (Vec<HistoryDay>, GridBook) {
    let mut days = HistoryDays::new();
    let mut book = GridBook::new();
    for l in lines(text) {
        if let HistoryLine::Tx(t) = &l {
            book.add(t);
        }
        days.add(l);
    }
    (days.finish(TODAY.call), book)
}

fn parts(text: &[String], before: u64) -> Vec<DayPart> {
    let (days, book) = days(text);
    days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, before)).collect()
}

fn json(batches: &[HistoryBatch]) -> Vec<Value> {
    batches.iter().map(|b| serde_json::to_value(b).unwrap()).collect()
}

const LATER: u64 = u64::MAX;

#[test]
fn a_day_under_todays_callsign_is_one_part_of_hist_batches_with_its_own_locator() {
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", "CQ Q0AAA EN52"), rx("231001", "120030", "Q0AAA Q0XYZ -05")], LATER);
    assert_eq!(p.len(), 1);
    let p = &p[0];
    assert_eq!((p.call.as_str(), p.date.as_str(), p.day, p.other_call, p.settings), ("Q0AAA", "2023-10-01", D0 / 86_400, false, false));
    assert_eq!((p.slots, p.decodes), (3, 2));
    let t = D0 + 12 * 3600;
    assert_eq!(
        json(&p.batches),
        vec![json!({"v":1,"kind":"heard","call":"Q0AAA","me":"EN52","app":APP,"src":"WSJT-X","band":"20m","dial":14_074_000,"mode":"FT8",
            "slots":[{"t":t,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0XYZ FN42"}]},{"t":t + 15,"tx":true},
                     {"t":t + 30,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"Q0AAA Q0XYZ -05"}]}],
            "hist":true})]
    );
}

// Promise 6: days with no transmission use today's settings, and are marked so.
#[test]
fn a_day_with_no_transmission_uses_todays_callsign_and_locator_marked_settings() {
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42")], LATER);
    assert_eq!((p[0].call.as_str(), p[0].settings, p[0].other_call), ("Q0AAA", true, false));
    let b = &json(&p[0].batches)[0];
    assert_eq!((b["call"].clone(), b["me"].clone(), b["settings"].clone(), b["hist"].clone()), (json!("Q0AAA"), json!("FN31"), json!(true), json!(true)));
}

// Promise 6: a day under an earlier callsign is flagged, for the operator to tick.
#[test]
fn a_day_under_another_callsign_is_flagged_and_grouped_by_that_callsign() {
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", "CQ Q0OLD/P EM12")], LATER);
    assert_eq!((p[0].call.as_str(), p[0].group.as_str(), p[0].other_call, p[0].settings), ("Q0OLD", "Q0OLD", true, false));
    assert_eq!(json(&p[0].batches)[0]["me"], json!("EM12"));
}

#[test]
fn a_day_whose_transmissions_show_no_callsign_is_flagged_and_sent_with_todays_settings_if_ticked() {
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", "TNX 73 GL")], LATER);
    assert_eq!((p[0].call.as_str(), p[0].group.as_str(), p[0].other_call, p[0].settings), ("Q0AAA", "", true, true));
}

#[test]
fn a_day_under_two_callsigns_is_split_by_the_nearest_transmission() {
    let p = parts(
        &[
            tx("231001", "080000", "CQ Q0OLD EM12"),
            rx("231001", "080015", "Q0OLD Q0XYZ -05"),
            tx("231001", "200000", "CQ Q0AAA EN52"),
            rx("231001", "200015", "Q0AAA Q0XYZ -07"),
        ],
        LATER,
    );
    let got: Vec<(&str, bool, u64)> = p.iter().map(|p| (p.call.as_str(), p.other_call, p.decodes)).collect();
    assert_eq!(got, vec![("Q0AAA", false, 1), ("Q0OLD", true, 1)]);
}

#[test]
fn a_locator_missing_from_the_days_own_transmissions_comes_from_the_nearest_that_shows_one() {
    let p = parts(
        &[
            tx("230901", "120000", "CQ Q0AAA EM00"),
            tx("231003", "120000", "CQ Q0AAA EN52"),
            rx("231001", "120000", "CQ Q0XYZ FN42"),
            tx("231001", "120015", "Q0XYZ Q0AAA -05"),
        ],
        LATER,
    );
    let day = p.iter().find(|p| p.date == "2023-10-01").unwrap();
    assert_eq!((json(&day.batches)[0]["me"].clone(), day.settings), (json!("EN52"), false));
}

// Promise 5: history stops where live heard began.
#[test]
fn nothing_at_or_after_the_live_start_is_in_a_part() {
    let t = D0 + 12 * 3600;
    let text = [rx("231001", "120000", "CQ Q0XYZ FN42"), rx("231001", "120015", "CQ Q0BBB FN42"), rx("231002", "120000", "CQ Q0CCC FN42")];
    let p = parts(&text, t + 15);
    assert_eq!(p.len(), 1);
    assert_eq!(json(&p[0].batches)[0]["slots"], json!([{"t":t,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0XYZ FN42"}]}]));
    assert!(parts(&text, D0).is_empty());
}

// Promise 3, in part: the same lines make the same batches, byte for byte.
#[test]
fn the_same_lines_make_the_same_parts() {
    let text: Vec<String> = (0..200).map(|i| rx("231001", &format!("{:02}{:02}{:02}", i / 240 + 1, (i / 4) % 60, (i % 4) * 15), &format!("CQ Q0X{} FN42", i % 7))).collect();
    let a: Vec<String> = parts(&text, LATER).iter().flat_map(|p| p.batches.iter().map(|b| serde_json::to_string(b).unwrap())).collect();
    let b: Vec<String> = parts(&text, LATER).iter().flat_map(|p| p.batches.iter().map(|b| serde_json::to_string(b).unwrap())).collect();
    assert_eq!(a, b);
    assert!(!a.is_empty());
}
