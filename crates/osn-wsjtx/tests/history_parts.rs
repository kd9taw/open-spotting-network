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

/// JTDX 2.2.159 lines on 2023-10-01, 20 m FT8: its dial line, then decodes and transmissions.
fn jtdx(rows: &[(&str, &str)]) -> Vec<String> {
    let mut out = vec!["20231001_120000  14.074 MHz  FT8 JTDX v2.2.159".to_string()];
    for (hhmmss, msg) in rows {
        out.push(match msg.strip_prefix("tx:") {
            Some(m) => format!("20231001_{hhmmss}.010(0.05)  Transmitting 14.074 MHz + 1500Hz  FT8:  {m}"),
            None => format!("20231001_{hhmmss}  -5  0.0 1000 ~ {msg}"),
        });
    }
    out
}

fn sources(p: &DayPart) -> Vec<String> {
    json(&p.batches).iter().map(|b| b["src"].as_str().unwrap().to_string()).collect()
}

// A JTDX writing only the decodes that hold my callsign (WriteDecodedALLTXT off) gives a false
// picture, as the live path says (`a_jtdx_writing_only_my_decodes_sends_no_heard`): a JTDX day
// whose every decode holds the day's callsign is left out, and its lines counted.
#[test]
fn a_jtdx_day_whose_every_decode_holds_my_callsign_is_left_out_and_counted() {
    let only_mine = jtdx(&[("120000", "Q0AAA Q0XYZ -05"), ("120015", "tx:Q0XYZ Q0AAA R-07"), ("120030", "<Q0AAA> Q0XYZ RR73")]);
    // Nothing to send; the part stays only to say how many lines were left out.
    let p = parts(&only_mine, LATER);
    assert_eq!((p.len(), p[0].batches.len(), p[0].mine_only), (1, 0, 3));

    // Beside WSJT-X's lines of the same day, only JTDX's share is left out, and counted.
    let mut both = only_mine.clone();
    both.extend([rx("231001", "130000", "CQ Q0XYZ FN42"), tx("231001", "130015", "Q0XYZ Q0AAA EN52")]);
    let p = parts(&both, LATER);
    assert_eq!(p.len(), 1);
    assert_eq!(sources(&p[0]), vec!["WSJT-X"]);
    assert_eq!(p[0].mine_only, 3);

    // One decode without my callsign and JTDX's share is kept.
    let mut whole = only_mine.clone();
    whole.push("20231001_120045  -9  0.1 1200 ~ CQ Q0XYZ FN42".to_string());
    let p = parts(&whole, LATER);
    assert_eq!((sources(&p[0]), p[0].mine_only, p[0].decodes), (vec!["JTDX".to_string()], 0, 3));
}

// Only a standard message sent by the operator gives a day's callsign: free text never makes a
// group to tick.
#[test]
fn free_text_transmissions_give_no_callsign() {
    for free in ["TNX Q0ZZZ 73", "Q0A Q0ZZ TNX", "73 Q0ZZZ GL"] {
        let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", free)], LATER);
        assert_eq!((p.len(), p[0].group.as_str(), p[0].call.as_str(), p[0].settings), (1, "", "Q0AAA", true), "{free}");
    }
    for (standard, call) in [("CQ Q0OLD EM12", "Q0OLD"), ("CQ DX Q0OLD EM12", "Q0OLD"), ("Q0XYZ Q0OLD -05", "Q0OLD"), ("Q0XYZ Q0OLD R-05", "Q0OLD"), ("Q0XYZ Q0OLD RR73", "Q0OLD"), ("Q0XYZ <Q0OLD/P> 73", "Q0OLD"), ("Q0XYZ Q0OLD R EM12", "Q0OLD"), ("Q0XYZ Q0OLD", "Q0OLD")] {
        let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", standard)], LATER);
        assert_eq!(p[0].group.as_str(), call, "{standard}");
    }
}

// WSJT-X 1.8.0 to 2.0.0 write no dial line when the dial moves to 30 MHz or above, so the
// reader marks every decode of that layout `dial_unsure`. Here the operator tunes from 20 m to
// 6 m at about 12:05 with nothing written; the 12:10 decode was heard on 6 m, as the 12:20
// transmission on 50.313 shows, but the file still says 14.074. Such decodes are left out and
// counted; the transmission, which carries its own dial, is sent.
#[test]
fn decodes_marked_dial_unsure_are_not_sent_under_a_band_and_are_counted() {
    let text: Vec<String> = [
        "2018-06-15 12:00  14.074 MHz  FT8",
        "120000 -12  0.3 1234 ~  CQ Q0XYZ FN42           ",
        "121000 -15  0.2 1500 ~  CQ Q0EEE EM12           ",
        "180615_122000  Transmitting 50.313 MHz  FT8:  Q0EEE Q0AAA EN52",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let unsure: Vec<String> = lines(&text)
        .into_iter()
        .filter_map(|l| match l {
            HistoryLine::Decode(d) if d.dial_unsure => Some(format!("{} {} {}", d.band, d.dial_hz, d.message)),
            _ => None,
        })
        .collect();
    assert_eq!(unsure, ["20m 14074000 CQ Q0XYZ FN42", "20m 14074000 CQ Q0EEE EM12"], "the reader flags both");
    let p = parts(&text, LATER);
    let sent: Vec<(Value, Value)> = p
        .iter()
        .flat_map(|p| json(&p.batches))
        .flat_map(|b| {
            let band = b["band"].clone();
            b["slots"].as_array().unwrap().iter().flat_map(|s| s["dec"].as_array().cloned().unwrap_or_default()).map(move |d| (band.clone(), d["msg"].clone())).collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(sent, Vec::<(Value, Value)>::new(), "decodes the reader marked dial_unsure were sent under a definite band");
    assert_eq!(p.iter().map(|p| p.dial_unsure).sum::<u64>(), 2, "the decodes left out are counted");
    let bands: Vec<Value> = p.iter().flat_map(|p| json(&p.batches)).map(|b| b["band"].clone()).collect();
    assert_eq!(bands, vec![json!("6m")], "the transmission still goes, on its own dial");
}

// A day of only flagged decodes sends nothing, but its part stays to say how many were left out.
#[test]
fn a_day_of_only_dial_unsure_decodes_is_kept_to_be_counted() {
    let text: Vec<String> = ["2018-06-15 12:00  14.074 MHz  FT8", "120000 -12  0.3 1234 ~  CQ Q0XYZ FN42           "].iter().map(|s| s.to_string()).collect();
    let p = parts(&text, LATER);
    assert_eq!((p.len(), p.first().map(|p| (p.batches.len(), p.dial_unsure))), (1, Some((0, 1))));
}

// Decodes that are not flagged are sent exactly as before: a day mixing WSJT-X 2.x lines with
// 1.8-2.0.0 ones makes the same parts as the same day with the flagged decode lines taken out.
#[test]
fn unflagged_lines_make_the_same_parts_as_without_the_flagged_ones() {
    let old_decodes = ["120000 -12  0.3 1234 ~  CQ Q0XYZ FN42           ", "121000 -15  0.2 1500 ~  CQ Q0EEE EM12           "];
    let mut mixed: Vec<String> = vec!["2023-10-01 12:00  14.074 MHz  FT8".to_string(), old_decodes[0].to_string(), old_decodes[1].to_string()];
    mixed.push("231001_122000  Transmitting 14.074 MHz  FT8:  CQ Q0AAA EN52".to_string());
    mixed.extend([rx("231001", "130000", "CQ Q0BBB FN42"), tx("231001", "130015", "Q0BBB Q0AAA EN52"), rx("231001", "130030", "Q0AAA Q0BBB -05")]);
    mixed.push(rx("231002", "080000", "CQ Q0CCC JO22"));
    let without: Vec<String> = mixed.iter().filter(|l| !old_decodes.contains(&l.as_str())).cloned().collect();
    let shape = |p: &[DayPart]| -> Vec<(String, String, Vec<Value>, u64, u64)> { p.iter().map(|p| (p.call.clone(), p.date.clone(), json(&p.batches), p.slots, p.decodes)).collect() };
    let (a, b) = (parts(&mixed, LATER), parts(&without, LATER));
    assert_eq!(shape(&a), shape(&b));
    assert_eq!(a.iter().map(|p| p.decodes).sum::<u64>(), 3, "every unflagged decode is still sent");
    assert_eq!(a.iter().map(|p| p.dial_unsure).sum::<u64>(), 2);
}
