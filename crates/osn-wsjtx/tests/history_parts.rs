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
    text.iter().flat_map(|l| r.read(format!("{l}\n").as_bytes())).collect()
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
    days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, before, false)).collect()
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

// ---- Decision 206: the narrower rule for WSJT-X 1.8.0 to 2.0.0 ------------------------------
//
// Those versions write a header when the dial changes below 30 MHz and none at or above it
// (`mainwindow.cpp`, tags wsjtx-1.8.0, wsjtx-1.9.1, wsjtx-2.0.0), and each transmission line
// carries the dial it went out on. A decode on a dial below 30 MHz whose next dial line is a
// transmission on that same dial, with no header between, was heard on that dial: leaving it
// and coming back would have written a header.

/// Every decode the parts send, as (band, dial, message).
fn sent(p: &[DayPart]) -> Vec<(String, u64, String)> {
    p.iter()
        .flat_map(|p| json(&p.batches))
        .flat_map(|b| {
            let (band, dial) = (b["band"].as_str().unwrap().to_string(), b["dial"].as_u64().unwrap());
            b["slots"].as_array().unwrap().iter().flat_map(|s| s["dec"].as_array().cloned().unwrap_or_default()).map(move |d| (band.clone(), dial, d["msg"].as_str().unwrap().to_string())).collect::<Vec<_>>()
        })
        .collect()
}

fn owned(text: &[&str]) -> Vec<String> {
    text.iter().map(|s| s.to_string()).collect()
}

// Promise 1: an HF decode followed, with no header between, by a transmission on the same
// dial is kept under that band.
#[test]
fn an_hf_decode_followed_by_a_transmission_on_the_same_dial_is_kept_under_that_band() {
    let text = owned(&[
        "2018-06-15 12:00  14.074 MHz  FT8",
        "120000 -12  0.3 1234 ~  CQ Q0XYZ FN42           ",
        "120000 -15  0.2 1500 ~  CQ Q0EEE EM12           ",
        "180615_120015  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0AAA EN52",
        "120030  -8  0.1 1234 ~  Q0AAA Q0XYZ -08         ",
        "180615_120045  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0AAA R-10",
    ]);
    let want = |m: &str| ("20m".to_string(), 14_074_000, m.to_string());
    assert_eq!(sent(&parts(&text, LATER)), vec![want("CQ Q0XYZ FN42"), want("CQ Q0EEE EM12"), want("Q0AAA Q0XYZ -08")]);
}

// Promise 4: a decode left out never reaches the duplicate check, so it cannot push out a
// good copy of the same decode from another program's file read after it.
#[test]
fn a_decode_left_out_never_pushes_a_good_copy_out_as_a_duplicate() {
    let old = ["2023-10-01 12:00  14.074 MHz  FT8", "120000 -12  0.3 1234 ~  CQ Q0XYZ FN42           "];
    let new = [rx("231001", "120000", "CQ Q0XYZ FN42")];
    let mut days = HistoryDays::new();
    for l in lines(&owned(&old)).into_iter().chain(lines(&new)) {
        days.add(l);
    }
    assert_eq!(days.duplicates(), 0, "the unproven copy took the good one's place");
    let p: Vec<DayPart> = days.finish(TODAY.call).iter().flat_map(|d| day_parts(d, &GridBook::new(), TODAY, APP, LATER, false)).collect();
    assert_eq!(sent(&p), vec![("20m".to_string(), 14_074_000, "CQ Q0XYZ FN42".to_string())]);
}

// Promise 2: a decode followed by a header, by a transmission on another dial, or by nothing,
// or on a dial at or above 30 MHz, is not sent, and is counted. The transmission still goes.
#[test]
fn a_decode_whose_dial_is_not_proven_is_left_out_and_counted() {
    let decode = "120000 -12  0.3 1234 ~  CQ Q0XYZ FN42           ";
    let cases: [(&str, Vec<&str>, Vec<&str>); 4] = [
        // Out to 6 m and back: the header on the way back looks like any other.
        ("a header between", vec!["2018-06-15 12:00  14.074 MHz  FT8", decode, "2018-06-15 12:01  14.074 MHz  FT8"], vec!["180615_120115  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0AAA EN52"]),
        ("a transmission on another dial", vec!["2018-06-15 12:00  14.074 MHz  FT8", decode], vec!["180615_120015  Transmitting 50.313 MHz  FT8:  Q0XYZ Q0AAA EN52"]),
        ("nothing after", vec!["2018-06-15 12:00  14.074 MHz  FT8", decode], vec![]),
        // 6 m to 2 m and back writes nothing.
        ("a dial at 30 MHz or above", vec!["2018-06-15 12:00  50.313 MHz  FT8", decode], vec!["180615_120015  Transmitting 50.313 MHz  FT8:  Q0XYZ Q0AAA EN52"]),
    ];
    for (case, before, after) in cases {
        let text = owned(&[before, after.clone()].concat());
        assert_eq!(sent(&parts(&text, LATER)), vec![], "{case}");
        let mut r = HistoryReader::new();
        let given: Vec<HistoryLine> = text.iter().flat_map(|l| r.read(format!("{l}\n").as_bytes())).collect();
        assert_eq!((r.counts().decodes, r.counts().dial_unsure), (0, 1), "{case}: {given:?}");
        // Decision 212: counted on its day, for that day's batches (`left`).
        assert_eq!((r.left_on(17_697), r.left_on(17_696), r.left_on(17_698)), (1, 0, 0), "{case}");
        assert_eq!(given.len(), after.len(), "{case}: the transmission is given");
    }
}

// Review of e725f22, B1: a recording replayed from a .wav file is written with the
// recording's time of day and no dial or header. Such a decode is never proven by a
// transmission: one stamped at or after the transmission, or a run broken by time going
// back, off the slot grid, or another mode, is left out and counted.
#[test]
fn a_replayed_or_broken_run_is_never_proven_by_a_transmission() {
    let cases: [(&str, Vec<&str>, Vec<&str>, u64); 4] = [
        (
            "a replay later in the day, then a live line going back in time",
            vec![
                "2018-06-15 10:00  14.074 MHz  FT8",
                "100000 -12  0.3 1234 ~  CQ Q0LIVE FN42          ",
                "180615_100015  Transmitting 14.074 MHz  FT8:  Q0LIVE Q0AAA EN52",
                "120000 -10  0.1 1500 ~  CQ Q0REPLAY EM12        ",
                "100030  -8  0.2 1234 ~  Q0AAA Q0LIVE -08        ",
                "180615_100045  Transmitting 14.074 MHz  FT8:  Q0LIVE Q0AAA R-10",
            ],
            vec!["CQ Q0LIVE FN42"],
            1,
        ),
        (
            "a replay stamped after the transmission",
            vec!["2018-06-15 10:00  14.074 MHz  FT8", "120000 -10  0.1 1500 ~  CQ Q0REPLAY EM12        ", "180615_100015  Transmitting 14.074 MHz  FT8:  CQ Q0AAA EN52"],
            vec![],
            1,
        ),
        (
            "a decode off the slot grid",
            vec!["2018-06-15 10:00  14.074 MHz  FT8", "100000 -12  0.3 1234 ~  CQ Q0XYZ FN42           ", "100010 -12  0.3 1234 ~  CQ Q0EEE EM12           ", "180615_100015  Transmitting 14.074 MHz  FT8:  CQ Q0AAA EN52"],
            vec![],
            1,
        ),
        (
            "a decode of another mode",
            vec!["2018-06-15 10:00  14.074 MHz  FT8", "100000 -12  0.3 1234 ~  CQ Q0XYZ FN42           ", "1001  -5  0.2 1500 @  CQ Q0GHI FN42                    ", "180615_100115  Transmitting 14.074 MHz  FT8:  CQ Q0AAA EN52"],
            vec![],
            1,
        ),
    ];
    for (case, text, want, unsure) in cases {
        let text = owned(&text);
        let msgs: Vec<String> = sent(&parts(&text, LATER)).into_iter().map(|(_, _, m)| m).collect();
        assert_eq!(msgs, want, "{case}");
        let mut r = HistoryReader::new();
        for l in &text {
            r.read(format!("{l}\n").as_bytes());
        }
        assert_eq!(r.counts().dial_unsure, unsure, "{case}");
    }
}

fn tx_slots(p: &[DayPart]) -> Vec<Value> {
    p.iter().flat_map(|p| json(&p.batches)).flat_map(|b| b["slots"].as_array().unwrap().clone()).filter(|s| s["tx"] == json!(true)).collect()
}

// Decisions 202 and 212: with what was sent turned on (the Companion: "Send contact
// outcomes" on), a history transmitting slot carries the message, its locator cut to four
// characters (decision 210), and its audio offset where the file has one; never a power,
// which ALL.TXT does not hold. Turned off, only tx: true, as 0.4.0 sent.
#[test]
fn transmitting_slots_carry_what_was_sent_only_when_turned_on() {
    let text = [
        rx("231001", "120000", "CQ Q0XYZ FN42"),
        tx("231001", "120015", "Q0XYZ Q0AAA JO22OI"),
        tx("231001", "120020", "Q0XYZ Q0AAA R-05"),
        "181220_093045  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0AAA RR73".to_string(),
    ];
    let (days, book) = days(&text);
    let on: Vec<DayPart> = days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, LATER, true)).collect();
    let t = D0 + 12 * 3600 + 15;
    let old = 1_545_298_245u64; // 2018-12-20 09:30:45
    assert_eq!(
        tx_slots(&on),
        vec![json!({"t":old,"tx":true,"msg":"Q0XYZ Q0AAA RR73"}), json!({"t":t,"tx":true,"msg":"Q0XYZ Q0AAA JO22","df":1500})]
    );
    let off: Vec<DayPart> = days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, LATER, false)).collect();
    assert_eq!(tx_slots(&off), vec![json!({"t":old,"tx":true}), json!({"t":t,"tx":true})]);
}

// Decision 210 with callsigns shaped as locators: a QSO with RP80AB keeps the peer whole
// (decoded sending before my call, so it is the call being worked), and the day stays mine; free
// text is still cut. On a day I was RP80AB (a special-event call), my own call is kept whole and
// the day is RP80AB's, its "Q2DX RP80AB -05" read by the day's CQ.
#[test]
fn a_qso_with_a_station_shaped_as_a_locator_keeps_its_callsign() {
    let text = [
        rx("231001", "120000", "CQ RP80AB KO85"),
        tx("231001", "120015", "RP80AB Q0AAA FN31"),
        rx("231001", "120030", "Q0AAA RP80AB -05"),
        tx("231001", "120045", "RP80AB Q0AAA R-12"),
        rx("231001", "120100", "Q0AAA RP80AB RR73"),
        tx("231001", "120115", "RP80AB Q0AAA 73"),
        tx("231001", "120145", "JO22OI Q0AAA"),
        tx("231001", "120215", "RA27AA Q0AAA FN31"),
        tx("231002", "120015", "CQ RP80AB KO85"),
        rx("231002", "120030", "RP80AB Q2DX EN52"),
        tx("231002", "120045", "Q2DX RP80AB -05"),
    ];
    let (days, book) = days(&text);
    let p: Vec<DayPart> = days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, LATER, true)).collect();
    let who: Vec<(&str, &str, bool)> = p.iter().map(|p| (p.call.as_str(), p.group.as_str(), p.other_call)).collect();
    assert_eq!(who, vec![("Q0AAA", "Q0AAA", false), ("RP80AB", "RP80AB", true)]);
    let msgs: Vec<Value> = tx_slots(&p).into_iter().map(|s| s["msg"].clone()).collect();
    assert_eq!(
        msgs,
        vec![
            json!("RP80AB Q0AAA FN31"), json!("RP80AB Q0AAA R-12"), json!("RP80AB Q0AAA 73"), json!("JO22 Q0AAA"), json!("RA27 Q0AAA FN31"),
            json!("CQ RP80AB KO85"), json!("Q2DX RP80AB -05"),
        ]
    );
}

// Review of ecf566c, B1: a free-text "CQ JO22OI" (no grid after it) is no callsign unless the
// day shows it by place or it is today's: it makes no JO22OI group, and is cut.
#[test]
fn a_free_text_cq_with_a_locator_makes_no_group_and_is_cut() {
    for (text, who) in [
        (vec![tx("231001", "120015", "CQ Q0AAA FN31"), tx("231001", "120045", "CQ JO22OI"), tx("231001", "120115", "Q2DX JO22OI")], ("Q0AAA", "Q0AAA")),
        (vec![tx("231001", "120045", "CQ JO22OI"), tx("231001", "120115", "Q2DX JO22OI")], ("Q0AAA", "")),
    ] {
        let (days, book) = days(&text);
        let p: Vec<DayPart> = days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, LATER, true)).collect();
        let parts: Vec<(&str, &str)> = p.iter().map(|p| (p.call.as_str(), p.group.as_str())).collect();
        assert_eq!(parts, vec![who], "{text:?}");
        let msgs: Vec<Value> = tx_slots(&p).into_iter().map(|s| s["msg"].clone()).collect();
        assert!(msgs.contains(&json!("CQ JO22")) && msgs.contains(&json!("Q2DX JO22")), "{msgs:?}");
        assert!(!format!("{:?}", p.iter().map(|p| json(&p.batches)).collect::<Vec<_>>()).contains("JO22OI"));
    }
}

// Review of ecf566c, should-fix 2: a station the day's own transmissions worked (an exchange
// to it: a report, R-report, RRR, RR73 or 73) and that was decoded sending that day is the
// call being worked all day, as WSJT-X's DX call keeps it live; not only when decoded in the
// 10 minutes before. Review of 8e91891: one never decoded that day is not (live would cut it
// too), so "JO22OI Q0AAA 73" is cut. Free text to a locator is still cut.
#[test]
fn a_station_the_days_transmissions_worked_and_decoded_is_never_cut() {
    let text = [
        tx("231001", "120015", "RP80AB Q0AAA FN31"),
        tx("231001", "120045", "RP80AB Q0AAA R-12"),
        tx("231001", "120115", "RP80AB Q0AAA 73"),
        tx("231001", "120145", "JO22OI Q0AAA"),
        tx("231001", "130015", "JO22OI Q0AAA 73"),
        tx("231001", "130045", "JO22OI Q0AAA"),
        rx("231001", "180000", "CQ RP80AB KO85"),
    ];
    let (days, book) = days(&text);
    let p: Vec<DayPart> = days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, LATER, true)).collect();
    let msgs: Vec<Value> = tx_slots(&p).into_iter().map(|s| s["msg"].clone()).collect();
    assert_eq!(
        msgs,
        vec![json!("RP80AB Q0AAA FN31"), json!("RP80AB Q0AAA R-12"), json!("RP80AB Q0AAA 73"), json!("JO22 Q0AAA"), json!("JO22 Q0AAA 73"), json!("JO22 Q0AAA")]
    );
}

/// The slots of all parts, as (t in half seconds, tx, decodes).
fn slot_list(p: &[DayPart]) -> Vec<(u64, bool, usize)> {
    p.iter()
        .flat_map(|p| json(&p.batches))
        .flat_map(|b| b["slots"].as_array().unwrap().clone())
        .map(|s| ((s["t"].as_f64().unwrap() * 2.0) as u64, s["tx"] == json!(true), s["dec"].as_array().map_or(0, Vec::len)))
        .collect()
}

// A bug in 0.4.0: a transmission stamped the second before its slot's edge went into the slot
// before, a listening slot, whose decodes were then dropped. The live rule (`Session`) places
// it in the slot that starts at the edge: FT4's slot on the half second (:22.5, stamped :22)
// and FT8 keyed early (:15, stamped :14).
#[test]
fn an_ft4_transmission_stamped_before_its_half_second_edge_is_in_that_slot() {
    let ft4 = |kind: &str, hhmmss: &str, msg: &str| {
        let (snr, dt, df) = if kind == "Rx" { ("-12", "0.3", "1234") } else { ("0", "0.0", "1500") };
        format!("231001_{hhmmss}    14.080 {kind} FT4    {snr:>3} {dt:>4} {df:>4} {msg}")
    };
    let p = parts(&[ft4("Rx", "120015", "CQ Q0XYZ FN42"), ft4("Tx", "120022", "Q0XYZ Q0AAA EN52"), ft4("Rx", "120030", "Q0AAA Q0XYZ -05")], LATER);
    let h = 2 * (D0 + 12 * 3600);
    assert_eq!(slot_list(&p), vec![(h + 30, false, 1), (h + 45, true, 0), (h + 60, false, 1)]);
}

#[test]
fn an_ft8_transmission_keyed_a_second_early_is_in_the_slot_it_was_keyed_for() {
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120014", "Q0XYZ Q0AAA EN52"), rx("231001", "120030", "Q0AAA Q0XYZ -05")], LATER);
    let h = 2 * (D0 + 12 * 3600);
    assert_eq!(slot_list(&p), vec![(h, false, 1), (h + 30, true, 0), (h + 60, false, 1)]);
    // Stamped inside its slot, as before.
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120016", "Q0XYZ Q0AAA EN52")], LATER);
    assert_eq!(slot_list(&p), vec![(h, false, 1), (h + 30, true, 0)]);
}

// Keyed a second before midnight: the transmission is the next day's first slot, in the next
// day's part, and every slot of a part stays on its UTC day (the server refuses one that is not).
#[test]
fn a_transmission_keyed_a_second_before_midnight_is_the_next_days() {
    let p = parts(&[rx("231001", "235945", "CQ Q0XYZ FN42"), tx("231001", "235959", "Q0XYZ Q0AAA EN52"), rx("231002", "000015", "Q0AAA Q0XYZ -05")], LATER);
    let next = 2 * (D0 + 86_400);
    assert_eq!(p.iter().map(|p| p.date.as_str()).collect::<Vec<_>>(), vec!["2023-10-01", "2023-10-02"]);
    assert_eq!(slot_list(&p[..1]), vec![(next - 30, false, 1)]);
    assert_eq!(slot_list(&p[1..]), vec![(next, true, 0), (next + 30, false, 1)]);
}

// Decision 212 (rev 57): a day whose decodes were left out because their band was not certain
// says how many on every batch of the day; a day with none says nothing.
#[test]
fn a_day_with_decodes_left_out_says_how_many_on_each_batch() {
    let text = [rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", "Q0XYZ Q0AAA EN52"), rx("231002", "120000", "CQ Q0BBB FN42")];
    let (mut days, book) = days(&text);
    days[0].left = 2;
    let p: Vec<DayPart> = days.iter().flat_map(|d| day_parts(d, &book, TODAY, APP, LATER, false)).collect();
    let left: Vec<Vec<Value>> = p.iter().map(|p| json(&p.batches).iter().map(|b| b["left"].clone()).collect()).collect();
    assert_eq!(left, vec![vec![json!(2)], vec![Value::Null]]);
}

// Decision 270: a day whose transmissions show my callsign with a prefix is listed by the
// callsign as sent, to be ticked, and stored under the plain one (decision 98). WSJT-X's messages
// with such a callsign show no locator, and the one my plain callsign shows is home's: not used.
#[test]
fn a_day_under_a_callsign_with_a_prefix_is_listed_as_sent_and_takes_no_locator_from_home() {
    let home = [tx("230930", "120000", "CQ Q0AAA EN52"), tx("231002", "120000", "CQ Q0AAA EN52")];
    for shown in ["CQ KH1/Q0AAA", "Q0XYZ <KH1/Q0AAA> R-07"] {
        let mut text = home.to_vec();
        text.extend([rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", shown)]);
        let p = parts(&text, LATER);
        let trip = p.iter().find(|p| p.date == "2023-10-01").unwrap();
        assert_eq!((trip.call.as_str(), trip.group.as_str(), trip.other_call, trip.settings), ("Q0AAA", "KH1/Q0AAA", true, true), "{shown}");
        assert!(p.iter().filter(|p| p.date != "2023-10-01").all(|p| (p.group.as_str(), p.other_call, p.settings) == ("Q0AAA", false, false)));
    }
    // A suffix is the plain callsign's day, as before.
    let p = parts(&[rx("231001", "120000", "CQ Q0XYZ FN42"), tx("231001", "120015", "CQ Q0AAA/P EN52")], LATER);
    assert_eq!((p[0].group.as_str(), p[0].other_call, p[0].settings), ("Q0AAA", false, false));
}

// One part a day is kept for a callsign, so a day showing both forms is one part, listed apart.
#[test]
fn a_day_showing_the_plain_and_the_prefixed_callsign_is_one_part_to_be_ticked() {
    let p = parts(&[tx("231001", "080000", "CQ Q0AAA EN52"), rx("231001", "080015", "Q0AAA Q0XYZ -05"), tx("231001", "200000", "CQ KH1/Q0AAA"), rx("231001", "200015", "CQ Q0BBB FN42")], LATER);
    assert_eq!(p.len(), 1);
    assert_eq!((p[0].call.as_str(), p[0].group.as_str(), p[0].other_call, p[0].settings, p[0].decodes), ("Q0AAA", "KH1/Q0AAA", true, true, 2));
}
