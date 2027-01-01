//! What the radio decoded, read from ALL.TXT or WSJT-X's UDP messages into `heard` batches
//! (decisions 160 and 167).

mod common;
use common::*;

use osn_outcome::heard::{HeardBatch, HeardBuilder};
use osn_wsjtx::{cut_locators, parse_all_txt_line, parse_settings_ini, HeardReader, HistoryLine, HistoryReader, JtdxAllTxt};
use serde_json::{json, Value};

/// 2026-12-03 00:00:00 UTC: a midnight, and a slot edge for both modes.
const T0: u64 = 1_796_256_000;
/// T0 as ALL.TXT stamps it.
const STAMP: &str = "261203_000000";

fn reader(src: &str) -> HeardReader {
    HeardReader::new(HeardBuilder::new("Q0AAA", "EN52", "OSN Companion 0.4.0", src))
}

fn line(r: &mut HeardReader, text: &str) {
    r.feed_line(&parse_all_txt_line(text.as_bytes()).unwrap_or_else(|e| panic!("{e:?}: {text:?}")));
}

fn json(batches: &[HeardBatch]) -> Vec<Value> {
    batches.iter().map(|b| serde_json::to_value(b).unwrap()).collect()
}

fn slots(batches: &[HeardBatch]) -> Vec<Value> {
    assert_eq!(batches.len(), 1, "{:?}", json(batches));
    json(batches)[0]["slots"].as_array().unwrap().clone()
}

// Promise 1, files: a decode keeps its time offset and audio frequency to the batch.
#[test]
fn an_all_txt_decode_reaches_the_batch_with_dt_and_df() {
    let mut r = reader("WSJT-X");
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15 -0.7  312 CQ Q0BBB FN42\n"));
    line(&mut r, "261203_000016    14.074 Tx FT8      0  0.0 1500 Q0BBB Q0AAA EN52\n");
    let b = json(&r.tick(T0 + 60));
    assert_eq!((b[0]["band"].clone(), b[0]["dial"].clone(), b[0]["src"].clone()), (json!("20m"), json!(14_074_000), json!("WSJT-X")));
    assert_eq!(
        b[0]["slots"],
        json!([{"t":T0,"dec":[{"df":312,"snr":-15,"dt":-0.7,"msg":"CQ Q0BBB FN42"}]}, {"t":T0 + 15,"tx":true}])
    );
}

#[test]
fn a_jtdx_decode_reaches_the_batch_with_dt_and_df() {
    let mut j = JtdxAllTxt::new();
    let mut r = reader("JTDX");
    for text in ["20261203_000000  14.074 MHz  FT8\n", "20261203_000000 -15  0.4  987 ~ CQ Q0BBB FN42\n"] {
        if let Some(l) = j.read(text.as_bytes(), T0 + 14).unwrap() {
            r.feed_line(&l);
        }
    }
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0,"dec":[{"df":987,"snr":-15,"dt":0.4,"msg":"CQ Q0BBB FN42"}]})]);
}

// Promise 1, UDP: a Decode message keeps its time offset and audio frequency to the batch.
#[test]
fn a_udp_decode_reaches_the_batch_with_dt_and_df() {
    let mut r = udp_reader();
    r.feed(T0 + 1, &status(StatusFields::default()));
    // The common builder writes a delta time of 0.3 s and an audio offset of 1234 Hz.
    r.feed(T0 + 14, &decode(0, -12, "CQ Q0BBB FN42"));
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0BBB FN42"}]})]);
}

#[test]
fn a_udp_decode_played_back_from_a_recording_is_not_sent() {
    let mut r = udp_reader();
    r.feed(T0 + 3600, &status(StatusFields::default()));
    r.feed(T0 + 3600, &decode(0, -12, "CQ Q0BBB FN42"));
    assert!(r.tick(T0 + 3700).is_empty());
}

// Promise 2: own transmissions over UDP are a flag on their slot.
#[test]
fn a_udp_transmission_is_a_flag_on_its_slot() {
    let mut r = reader("WSJT-X");
    r.feed(T0 + 14, &status(StatusFields { tx_enabled: true, transmitting: true, tx_message: Some("Q0BBB Q0AAA EN52"), ..Default::default() }));
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true})]);
}

// Promise 3: a Status that says WSJT-X is decoding makes an empty slot observed.
#[test]
fn udp_showing_the_program_decoding_makes_an_empty_slot_observed() {
    let mut r = reader("WSJT-X");
    // WSJT-X starts decoding an FT8 slot about 12 s in, and may finish after the slot ends.
    r.feed(T0 + 15 + 12, &status(StatusFields { decoding: true, ..Default::default() }));
    r.feed(T0 + 30 + 16, &status(StatusFields { decoding: true, ..Default::default() }));
    assert_eq!(slots(&r.tick(T0 + 90)), vec![json!({"t":T0 + 15,"dec":[]}), json!({"t":T0 + 30,"dec":[]})]);
}

#[test]
fn from_files_alone_a_short_gap_is_inferred() {
    let mut r = reader("WSJT-X");
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n"));
    line(&mut r, "261203_000030    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n");
    assert_eq!(slots(&r.tick(T0 + 60))[1], json!({"t":T0 + 15,"dec":[],"inf":true}));
}

// Promise 4 (decision 139): a JTDX writing only decodes with my callsign gives no picture.
#[test]
fn a_jtdx_writing_only_my_decodes_sends_no_heard() {
    let only_mine = parse_settings_ini("[Configuration]\nMyCall=Q0AAA\nWriteDecodedALLTXT=false\n");
    let mut j = JtdxAllTxt::new();
    let mut r = reader("JTDX");
    r.program_settings(&only_mine);
    for text in ["20261203_000000  14.074 MHz  FT8\n", "20261203_000000 -15  0.4  987 ~ Q0AAA Q0BBB FN42\n", "20261203_000030 -15  0.4  987 ~ Q0AAA Q0BBB R-10\n"] {
        if let Some(l) = j.read(text.as_bytes(), T0 + 44).unwrap() {
            r.feed_line(&l);
        }
    }
    r.feed(T0 + 44, &decode(30, -12, "Q0AAA Q0BBB R-10"));
    assert!(r.tick(T0 + 120).is_empty());
}

#[test]
fn a_jtdx_set_to_write_only_my_decodes_drops_what_it_held() {
    let mut r = reader("JTDX");
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n"));
    r.program_settings(&parse_settings_ini("[Configuration]\nWriteDecodedALLTXT=false\n"));
    assert!(r.tick(T0 + 60).is_empty());
}

#[test]
fn a_jtdx_writing_every_decode_sends_heard() {
    let mut r = reader("JTDX");
    r.program_settings(&parse_settings_ini("[Configuration]\nWriteDecodedALLTXT=true\n"));
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n"));
    assert_eq!(r.tick(T0 + 60).len(), 1);
}

/// One decode as the batch carries it.
fn only_decode(r: &mut HeardReader, now: u64) -> Value {
    let s = slots(&r.tick(now));
    s[0]["dec"][0].clone()
}

/// A decode line of WSJT-X 2.x and 3.x: the message in 37 columns, the low-confidence `?`
/// in the 37th, then a space and the a-priori mark (decoder.f90, `a37,1x,a2`).
fn marked(message: &str, low: bool, ap: &str) -> String {
    let mut field = format!("{message:<37}");
    if low {
        field.replace_range(36..37, "?");
    }
    format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 {field} {ap}\n")
}

#[test]
fn the_a_priori_mark_becomes_a_flag() {
    let mut r = reader("WSJT-X");
    line(&mut r, &marked("Q0AAA Q0BBB RR73", false, "a1"));
    assert_eq!(only_decode(&mut r, T0 + 60), json!({"df":1234,"snr":-15,"dt":0.1,"msg":"Q0AAA Q0BBB RR73","ap":true}));
}

#[test]
fn the_low_confidence_mark_becomes_a_flag() {
    let mut r = reader("WSJT-X");
    line(&mut r, &marked("CQ Q0BBB FN42", true, ""));
    line(&mut r, &marked("Q0AAA Q0BBB -12", true, "a7"));
    let s = slots(&r.tick(T0 + 60));
    assert_eq!(s[0]["dec"][0], json!({"df":1234,"snr":-15,"dt":0.1,"msg":"CQ Q0BBB FN42","lowq":true}));
    assert_eq!(s[0]["dec"][1], json!({"df":1234,"snr":-15,"dt":0.1,"msg":"Q0AAA Q0BBB -12","ap":true,"lowq":true}));
}

#[test]
fn a_question_mark_in_free_text_is_text() {
    let mut r = reader("WSJT-X");
    line(&mut r, &marked("TNX QSO ?", false, ""));
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 TNX QSO ?\n"));
    let s = slots(&r.tick(T0 + 60));
    assert_eq!(s[0]["dec"][0]["msg"], json!("TNX QSO ?"));
    assert_eq!(s[0]["dec"][1]["msg"], json!("TNX QSO ?"));
    assert!(s[0]["dec"][0].get("lowq").is_none() && s[0]["dec"][1].get("lowq").is_none());
}

#[test]
fn a_udp_decode_marked_low_confidence_carries_the_flag() {
    let mut r = udp_reader();
    r.feed(T0 + 1, &status(StatusFields::default()));
    let mut p = Packet::new(2);
    p.bool(true).u32(0).i32(-20).f64(0.1).u32(1500).str("~").str("CQ Q0BBB FN42").bool(true).bool(false);
    r.feed(T0 + 14, &p.0);
    assert_eq!(only_decode(&mut r, T0 + 60), json!({"df":1500,"snr":-20,"dt":0.1,"msg":"CQ Q0BBB FN42","lowq":true}));
}

#[test]
fn files_and_udp_give_the_same_message_for_one_decode() {
    let mut files = reader("WSJT-X");
    line(&mut files, &marked("Q0AAA Q0BBB RR73", false, "a2"));
    let mut udp = udp_reader();
    udp.feed(T0 + 1, &status(StatusFields::default()));
    udp.feed(T0 + 14, &decode(0, -15, "Q0AAA Q0BBB RR73"));
    assert_eq!(only_decode(&mut files, T0 + 60)["msg"], only_decode(&mut udp, T0 + 60)["msg"]);
}

/// A reader that takes its decodes from UDP, for a client that reads no files.
fn udp_reader() -> HeardReader {
    HeardReader::from_udp(HeardBuilder::new("Q0AAA", "EN52", "OSN Companion 0.4.0", "WSJT-X"))
}

// Review finding 1: the Companion reads ALL.TXT and listens to UDP at once. One decode,
// seen both ways, is sent once.
#[test]
fn one_decode_seen_in_all_txt_and_over_udp_is_sent_once() {
    for mut r in [reader("WSJT-X"), udp_reader()] {
        r.feed(T0 + 1, &status(StatusFields::default()));
        r.feed(T0 + 14, &decode(0, -12, "CQ Q0BBB FN42"));
        line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -12  0.3 1234 CQ Q0BBB FN42\n"));
        assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0BBB FN42"}]})]);
    }
}

// Review finding 2: the server refuses a whole batch holding a slot more than seven days old
// or more than ten minutes ahead (src/heard.ts), so such slots are dropped and counted.
#[test]
fn old_and_future_lines_are_dropped_and_counted_and_live_ones_still_go() {
    let mut r = reader("WSJT-X");
    for text in [
        "261125_000000    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n", // eight days old
        "261127_000000    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n", // six days old: taken
        "261203_000000    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n",
        "261203_001500    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n", // fifteen minutes ahead
        "261203_000015    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n",
    ] {
        line(&mut r, text);
    }
    let t: Vec<u64> = slots(&r.tick(T0 + 60)).iter().map(|s| s["t"].as_u64().unwrap()).collect();
    assert_eq!(t, vec![T0 - 6 * 86400, T0, T0 + 15]);
    assert_eq!(r.out_of_window(), 2);
}

// Review finding 3: a decode written after WSJT-X said it was decoding, and read 20 s after
// its FT8 slot ended, still goes out in its slot; no slot is ever sent empty and then decoded.
#[test]
fn a_late_decode_goes_out_in_its_slot_and_never_after_an_empty_one() {
    let mut r = reader("WSJT-X");
    r.feed(T0 + 12, &status(StatusFields { decoding: true, ..Default::default() }));
    let mut sent = json(&r.tick(T0 + 35));
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n"));
    sent.extend(json(&r.tick(T0 + 95)));
    let t0: Vec<&Value> = sent.iter().flat_map(|b| b["slots"].as_array().unwrap()).filter(|s| s["t"] == json!(T0)).collect();
    assert_eq!(t0, vec![&json!({"t":T0,"dec":[{"df":1234,"snr":-15,"dt":0.1,"msg":"CQ Q0BBB FN42"}]})]);
}

// A UDP Decode whose text carries ALL.TXT's 37 columns and marks gives what the file does.
#[test]
fn a_udp_decode_in_the_37_column_layout_gives_the_files_message_and_flags() {
    for (low, ap) in [(false, "a1"), (true, "a3"), (false, "")] {
        let text = marked("Q0AAA Q0BBB RR73", low, ap);
        let mut files = reader("WSJT-X");
        line(&mut files, &text);
        let mut udp = udp_reader();
        udp.feed(T0 + 1, &status(StatusFields::default()));
        let field = text.split_at(48).1.trim_end_matches('\n');
        let mut p = Packet::new(2);
        p.bool(true).u32(0).i32(-15).f64(0.1).u32(1234).str("~").str(field).bool(false).bool(false);
        udp.feed(T0 + 14, &p.0);
        assert_eq!(only_decode(&mut udp, T0 + 60), only_decode(&mut files, T0 + 60), "{text:?}");
    }
}

// Live decodes and the history upload strip the decoder's marks through one function: the
// same ALL.TXT line gives the same message and flags both ways.
#[test]
fn live_and_history_read_the_same_line_alike() {
    let lines = [
        format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 CQ Q0BBB FN42\n"),
        marked("Q0AAA Q0BBB RR73", false, "a1"),
        marked("Q0AAA Q0BBB -12", true, "a7"),
        marked("CQ Q0BBB FN42", true, ""),
        marked("Q0AAA Q0BBB RR73", false, "a"),
        marked("TNX QSO ?", false, ""),
        format!("{STAMP}    14.074 Rx FT8    -15  0.1 1234 TNX QSO ?\n"),
    ];
    for text in lines {
        let mut live = reader("WSJT-X");
        line(&mut live, &text);
        let d = only_decode(&mut live, T0 + 60);
        let live = (d["msg"].as_str().unwrap().to_string(), d.get("ap").is_some(), d.get("lowq").is_some());
        let Some(HistoryLine::Decode(h)) = HistoryReader::new().read(text.as_bytes()).pop() else { panic!("history: {text:?}") };
        assert_eq!(live, (h.message, h.ap, h.lowq), "{text:?}");
    }
}

// Review 2, finding 1: a slot a UDP Decode proved decoded is never sent as `"dec":[]`. It
// waits for its decodes from ALL.TXT and goes out with them, read late or not.
#[test]
fn a_slot_udp_showed_decoded_waits_for_its_file_line_and_is_never_sent_empty() {
    let mut r = reader("WSJT-X");
    r.feed(T0 + 1, &status(StatusFields::default()));
    r.feed(T0 + 14, &decode(0, -12, "CQ Q0BBB FN42"));
    assert!(r.tick(T0 + 60).is_empty());
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -12  0.3 1234 CQ Q0BBB FN42\n"));
    assert_eq!(slots(&r.tick(T0 + 120)), vec![json!({"t":T0,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0BBB FN42"}]})]);
    assert_eq!(r.missing_decodes(), 0);
}

// Its decodes never arriving, the slot is dropped once it ages out, and counted.
#[test]
fn a_slot_udp_showed_decoded_whose_decodes_never_come_is_dropped_and_counted() {
    let mut r = reader("WSJT-X");
    r.feed(T0 + 1, &status(StatusFields::default()));
    r.feed(T0 + 14, &decode(0, -12, "CQ Q0BBB FN42"));
    for now in (T0 + 60..=T0 + 900).step_by(60) {
        assert!(r.tick(now).is_empty(), "at T0 + {}", now - T0);
    }
    assert_eq!(r.missing_decodes(), 1);
}

// The same from UDP alone: a decode the server would refuse is dropped and counted, and its
// slot, known to hold a decode, is not sent empty.
#[test]
fn a_udp_decode_the_server_would_refuse_leaves_no_empty_slot() {
    let mut r = udp_reader();
    r.feed(T0 + 1, &status(StatusFields::default()));
    r.feed(T0 + 14, &decode(0, 99, "CQ Q0BBB FN42"));
    assert!(r.tick(T0 + 60).is_empty());
    assert_eq!(r.unreadable(), 1);
    for now in (T0 + 120..=T0 + 900).step_by(60) {
        assert!(r.tick(now).is_empty(), "at T0 + {}", now - T0);
    }
    assert_eq!(r.missing_decodes(), 1);
}

// Review 2, finding 3: decodes dropped for their marks or for a range the server checks are
// counted, as out-of-window slots are. WSJT-X's a-priori levels are 1 to 7 (FT8 1 to 6 in
// ft8b.f90 and 7 in ft8_decode.f90, FT4 1 to 6 in ft4_decode.f90); `a8` is not a mark.
#[test]
fn decodes_dropped_for_their_marks_or_ranges_are_counted() {
    let mut r = reader("WSJT-X");
    line(&mut r, &marked("Q0AAA Q0BBB RR73", false, "a8"));
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8     99  0.1 1234 CQ Q0BBB FN42\n"));
    line(&mut r, &marked("Q0AAA Q0CCC RR73", false, "a7"));
    assert_eq!(only_decode(&mut r, T0 + 60)["msg"], json!("Q0AAA Q0CCC RR73"));
    assert_eq!(r.unreadable(), 2);
}

// Review 3, finding 1: a decode dropped from ALL.TXT, for a value the server refuses or for
// marks that are not the decoder's, still shows its slot was decoded. With files only, that
// slot is never inferred empty between its neighbours; it waits, then is dropped and counted.
#[test]
fn a_dropped_file_decode_keeps_its_slot_from_being_inferred_empty() {
    let bad = [
        "261203_000015    14.074 Rx FT8     99  0.1 1234 CQ Q0CCC FN42\n".to_string(),
        marked("Q0AAA Q0CCC RR73", false, "a8").replace(STAMP, "261203_000015"),
    ];
    for bad in bad {
        let mut r = reader("WSJT-X");
        line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -12  0.3 1234 CQ Q0BBB FN42\n"));
        line(&mut r, &bad);
        line(&mut r, "261203_000030    14.074 Rx FT8    -12  0.3 1234 CQ Q0DDD FN42\n");
        let t: Vec<Value> = slots(&r.tick(T0 + 200)).iter().map(|s| s["t"].clone()).collect();
        assert_eq!(t, vec![json!(T0), json!(T0 + 30)], "{bad:?}");
        for now in (T0 + 260..=T0 + 900).step_by(60) {
            assert!(r.tick(now).is_empty(), "{bad:?} at T0 + {}", now - T0);
        }
        assert_eq!((r.unreadable(), r.missing_decodes()), (1, 1), "{bad:?}");
    }
}

// Decision 210: a 6-character locator in my own transmitted message is cut to 4 characters.
// The rows, with why each group is there, are in cut-locators.json, shared with the server's
// port of the rule (test/cut-locators.test.ts), so both sides are held to the same rows.
#[test]
fn a_six_character_locator_in_my_message_is_cut_to_four() {
    let groups: Vec<Value> = serde_json::from_str(include_str!("cut-locators.json")).unwrap();
    let mut n = 0;
    for case in groups.iter().flat_map(|g| g["cases"].as_array().unwrap()) {
        let [me, worked, given, sent] = [0, 1, 2, 3].map(|i| case[i].as_str().unwrap());
        assert_eq!(cut_locators(given, me, worked), sent, "{me} working {worked}: {given}");
        n += 1;
    }
    assert!(n >= 61, "the rows are read: {n}");
}

// Decision 210, live: the call being worked is the DX call WSJT-X's Status gives, or a station
// decoded sending in the ten minutes before, whom my message calls (word 2 my callsign). A
// station shaped as a locator is then sent whole; free text and a station not heard are cut.
#[test]
fn live_the_call_being_worked_is_never_cut() {
    let mut r = sending("WSJT-X", None);
    r.feed(T0 + 14, &status(StatusFields { dx_call: "RP80AB", tx_enabled: true, transmitting: true, tx_message: Some("RP80AB Q0AAA EN52"), ..Default::default() }));
    assert_eq!(slots(&r.tick(T0 + 60))[0]["msg"], json!("RP80AB Q0AAA EN52"), "the DX call");

    let mut r = sending("WSJT-X", None);
    line(&mut r, &format!("{STAMP}    14.074 Rx FT8    -15 -0.7  312 CQ RP80AB KO85\n"));
    line(&mut r, "261203_000016    14.074 Tx FT8      0  0.0 1500 RP80AB Q0AAA EN52\n");
    line(&mut r, "261203_000046    14.074 Tx FT8      0  0.0 1500 <GB22GD> Q0AAA -05\n");
    line(&mut r, "261203_000116    14.074 Tx FT8      0  0.0 1500 JO22OI Q0AAA\n");
    line(&mut r, "261203_001116    14.074 Tx FT8      0  0.0 1500 RP80AB Q0AAA RR73\n");
    let msgs: Vec<Value> = slots(&r.tick(T0 + 1200)).into_iter().filter(|s| s["tx"] == json!(true)).map(|s| s["msg"].clone()).collect();
    assert_eq!(msgs, vec![json!("RP80AB Q0AAA EN52"), json!("<GB22GD> Q0AAA -05"), json!("JO22 Q0AAA"), json!("RP80 Q0AAA RR73")]);
}

fn sending(src: &str, power_w: Option<f64>) -> HeardReader {
    let mut r = reader(src);
    r.set_tx_text(true, power_w);
    r
}

// Decision 202 (rev 54), live from ALL.TXT: my transmitting slot carries the message (its
// locator cut, decision 210), its audio offset, and the power the operator typed.
#[test]
fn a_transmission_from_all_txt_carries_what_was_sent_when_turned_on() {
    let mut r = sending("WSJT-X", Some(40.0));
    line(&mut r, "261203_000016    14.074 Tx FT8      0  0.0 1712 Q0BBB Q0AAA JO22OI\n");
    line(&mut r, "261203_000020    14.074 Tx FT8      0  0.0 1500 Q0BBB Q0AAA R-05\n");
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true,"msg":"Q0BBB Q0AAA JO22","df":1712,"powerW":40.0,"powerSrc":"typed"})]);

    let mut r = reader("WSJT-X");
    line(&mut r, "261203_000016    14.074 Tx FT8      0  0.0 1712 Q0BBB Q0AAA JO22OI\n");
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true})], "off: as 0.4.0");
}

#[test]
fn a_transmission_from_udp_carries_what_was_sent_when_turned_on() {
    let mut r = sending("WSJT-X", None);
    r.feed(T0 + 14, &status(StatusFields { tx_enabled: true, transmitting: true, tx_message: Some("Q0BBB Q0AAA JO22OI"), ..Default::default() }));
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true,"msg":"Q0BBB Q0AAA JO22","df":1200})]);

    let mut r = sending("WSJT-X", None);
    r.feed(T0 + 14, &status(StatusFields { tx_enabled: true, transmitting: true, tx_message: None, ..Default::default() }));
    assert_eq!(slots(&r.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true,"df":1200})], "an old WSJT-X: the offset only");
}

#[test]
fn turned_off_a_transmission_carries_nothing_of_what_was_sent() {
    let mut r = sending("WSJT-X", Some(40.0));
    line(&mut r, "261203_000016    14.074 Tx FT8      0  0.0 1712 Q0BBB Q0AAA EN52\n");
    r.set_tx_text(false, Some(40.0));
    line(&mut r, "261203_000031    14.074 Tx FT8      0  0.0 1712 Q0BBB Q0AAA R-05\n");
    assert_eq!(slots(&r.tick(T0 + 120)), vec![json!({"t":T0 + 15,"tx":true}), json!({"t":T0 + 30,"tx":true})]);
}

/// One exchange as WSJT-X's own source orders it (times in seconds after T0, on the other
/// computer's clock): period 0 is received, my transmission in period 1 begins at `start` in
/// it, period 2 is received. `behind` is how far this computer's clock is behind the other's.
fn exchange(r: &mut HeardReader, mode: &str, start: f64, behind: f64) -> Vec<Value> {
    let (len, decoding, end) = if mode == "FT4" { (7.5, 6.05, 6.04) } else { (15.0, 11.8, 13.64) };
    let st = |transmitting, decoding| status(StatusFields { mode, tx_enabled: true, transmitting, decoding, tx_message: Some("Q0BBB Q0AAA EN52"), ..Default::default() });
    let mut sent = vec![(0.05, st(false, false))];
    for p in [0.0, 2.0 * len] {
        sent.push((p + decoding, st(false, true)));
        sent.push((p + decoding + 0.4, decode(p as u32, -12, "CQ Q0BBB FN42")));
        sent.push((p + len - 0.2, decode(p as u32, -15, "CQ Q0CCC FN42")));
        sent.push((p + len - 0.1, st(false, false)));
    }
    // The Status is repeated for as long as the transmission lasts.
    let mut t = start;
    while t < end {
        sent.push((len + t, st(true, false)));
        t += 0.7;
    }
    sent.push((len + end, st(true, false)));
    sent.push((len + end + 0.05, st(false, false)));
    sent.sort_by(|a, b| a.0.total_cmp(&b.0));
    for (t, datagram) in sent {
        r.feed((T0 as f64 + t - behind).floor() as u64, &datagram);
    }
    // Two periods received, and mine between them: `[start, true]` where transmitting, else
    // `[start, number of decodes]`.
    slots(&r.tick(T0 + 120)).iter().map(|s| if s["tx"] == json!(true) { json!([s["t"], true]) } else { json!([s["t"], s["dec"].as_array().unwrap().len()]) }).collect()
}

fn as_sent(mode: &str) -> Vec<Value> {
    if mode == "FT4" { vec![json!([T0, 2]), json!([T0 as f64 + 7.5, true]), json!([T0 + 15, 2])] } else { vec![json!([T0, 2]), json!([T0 + 15, true]), json!([T0 + 30, 2])] }
}

// Decodes over UDP from another computer: with this clock behind, my transmission is still
// put in its own period, and the period before keeps its decodes.
#[test]
fn over_udp_with_this_clock_behind_an_ft8_transmission_is_in_its_own_period() {
    for behind in [0.5, 1.0, 1.1, 1.5, 2.0, 2.5, 3.0] {
        assert_eq!(exchange(&mut udp_reader(), "FT8", 0.05, behind), as_sent("FT8"), "{behind} s behind");
    }
}

#[test]
fn over_udp_with_this_clock_up_to_a_second_and_a_half_behind_an_ft4_transmission_is_in_its_own_period() {
    for behind in [0.5, 0.6, 1.0, 1.25, 1.5] {
        assert_eq!(exchange(&mut udp_reader(), "FT4", 0.05, behind), as_sent("FT4"), "{behind} s behind");
        // A transmission in the period that starts on a whole second.
        let mut r = udp_reader();
        let on = |transmitting| status(StatusFields { mode: "FT4", transmitting, ..Default::default() });
        r.feed(T0 + 8, &on(false));
        r.feed((T0 as f64 + 15.05 - behind) as u64, &on(true));
        assert_eq!(slots(&r.tick(T0 + 120)), vec![json!({"t":T0 + 15,"tx":true})], "{behind} s behind");
    }
}

#[test]
fn over_udp_with_the_clocks_equal_or_this_one_ahead_a_transmission_is_in_its_own_period() {
    for ahead in [0.0, 1.0, 2.0, 3.0] {
        for mode in ["FT8", "FT4"] {
            assert_eq!(exchange(&mut udp_reader(), mode, 0.05, -ahead), as_sent(mode), "{mode}, {ahead} s ahead");
        }
    }
}

// WSJT-X begins none after three quarters of a period (mainwindow.cpp, `fTR < 0.75`).
#[test]
fn over_udp_a_transmission_begun_late_stays_in_the_period_it_began_in() {
    for (mode, start, behind) in [("FT8", 5.0, 3.0), ("FT8", 11.25, 0.0), ("FT8", 11.25, 3.0), ("FT8", 8.9, -3.0), ("FT4", 2.0, 1.5), ("FT4", 5.4, 0.0), ("FT4", 5.6, 1.5)] {
        assert_eq!(exchange(&mut udp_reader(), mode, start, behind), as_sent(mode), "{mode} begun {start} s in, {behind} s behind");
    }
}

// The price: one begun in the last 3 s of a period (FT4: 2 s) is taken for the next one's.
// JTDX can begin one so late (FT8 to 13.6 s in, FT4 to 6), WSJT-X only in FT4's 5.5 to 5.6 s.
#[test]
fn over_udp_a_transmission_begun_in_a_periods_last_seconds_is_taken_for_the_next() {
    let begun = |at, mode| own_periods(udp_reader(), &[(at - 1, false, D20, mode), (at, true, D20, mode), (at + 1, false, D20, mode)]);
    assert_eq!((begun(26, "FT8"), begun(27, "FT8")), (vec![(D20, 15.0)], vec![(D20, 30.0)]));
    assert_eq!((begun(5, "FT4"), begun(6, "FT4")), (vec![(D20, 0.0)], vec![(D20, 7.5)]));
    assert_eq!((begun(12, "FT4"), begun(13, "FT4")), (vec![(D20, 7.5)], vec![(D20, 15.0)]));
}

/// The transmitting periods, as (dial, seconds after T0), of Statuses that arrive at `at`
/// seconds after T0 saying (transmitting, dial, mode).
fn own_periods(r: HeardReader, statuses: &[(u64, bool, u64, &str)]) -> Vec<(u64, f64)> {
    own_periods_of(r, &statuses.iter().map(|&(at, on, dial, mode)| ("WSJT-X", at, on, dial, mode)).collect::<Vec<_>>())
}

/// The same, each Status with the id of the program that sent it first.
fn own_periods_of(mut r: HeardReader, statuses: &[(&str, u64, bool, u64, &str)]) -> Vec<(u64, f64)> {
    for &(id, at, transmitting, dial_hz, mode) in statuses {
        r.feed(T0 + at, &sent_by(id, &status(StatusFields { dial_hz, mode, transmitting, ..Default::default() })));
    }
    let batches = json(&r.tick(T0 + 300));
    let own = |b: &Value| b["slots"].as_array().unwrap().iter().filter(|s| s["tx"] == json!(true)).map(|s| (b["dial"].as_u64().unwrap(), s["t"].as_f64().unwrap() - T0 as f64)).collect::<Vec<_>>();
    batches.iter().flat_map(own).collect()
}

const D20: u64 = 14_074_000;
const D40: u64 = 7_074_000;

#[test]
fn over_udp_one_transmission_is_never_in_two_periods() {
    let ft8 = |s: &[(u64, bool)]| own_periods(udp_reader(), &s.iter().map(|&(at, on)| (at, on, D20, "FT8")).collect::<Vec<_>>());
    // Stopped early and begun again, this clock equal and 3 s behind.
    assert_eq!(ft8(&[(10, false), (15, true), (18, false), (21, true), (28, false)]), vec![(D20, 15.0)]);
    assert_eq!(ft8(&[(8, false), (12, true), (15, false), (18, true), (25, false)]), vec![(D20, 15.0)]);
    // Repeated to its end, this clock 3 s ahead: the last arrives in the next period by it.
    assert_eq!(ft8(&[(10, false), (18, true), (24, true), (31, true), (32, false)]), vec![(D20, 15.0)]);
    // First seen when it was well under way: where the clock says, never the next period.
    assert_eq!(ft8(&[(27, true), (28, true), (29, false)]), vec![(D20, 15.0)]);
    // Two transmissions, the Status that ended the first lost.
    assert_eq!(ft8(&[(10, false), (15, true), (45, true), (58, false)]), vec![(D20, 15.0), (D20, 45.0)]);
}

// Tune is not one period's transmission: each period a Status shows it in is marked.
#[test]
fn over_udp_tune_marks_the_periods_a_status_shows_it_in() {
    let tune = [(3, false, D20, "FT8"), (5, true, D20, "FT8"), (9, true, D20, "FT8"), (27, true, D20, "FT8"), (40, true, D20, "FT8"), (50, false, D20, "FT8")];
    assert_eq!(own_periods(udp_reader(), &tune), vec![(D20, 0.0), (D20, 15.0), (D20, 30.0)]);
}

#[test]
fn over_udp_a_band_or_mode_change_while_transmitting_keeps_the_period() {
    // 3 s behind: the one period, on each band a Status gave.
    let band = [(8, false, D20, "FT8"), (12, true, D20, "FT8"), (14, true, D40, "FT8"), (20, true, D40, "FT8"), (25, false, D40, "FT8")];
    assert_eq!(own_periods(udp_reader(), &band), vec![(D20, 15.0), (D40, 15.0)]);
    // To the other mode: that mode's period, by the clock.
    let mode = [(14, false, D20, "FT8"), (15, true, D20, "FT8"), (24, true, D20, "FT4"), (25, true, D20, "FT4"), (26, false, D20, "FT4")];
    assert_eq!(own_periods(udp_reader(), &mode), vec![(D20, 22.5), (D20, 15.0)]);
}

// Two programs sending to one port: each one's Statuses say nothing of the other's transmission.
#[test]
fn over_udp_another_program_receiving_moves_no_transmission() {
    // Mine is sent from `begin` to `end` by this clock, its Status repeated every second.
    for (mode, begin, end, period) in [("FT8", 15, 28, 15.0), ("FT8", 12, 25, 15.0), ("FT4", 15, 20, 15.0), ("FT4", 7, 13, 7.5), ("FT4", 6, 12, 7.5)] {
        for dial in [D20, D40] {
            let seconds = begin - 2..=end + 4;
            // The other's Status, just before or just after mine, in one second or in all.
            for other in seconds.clone().map(Some).chain([None]) {
                for first in [true, false] {
                    let mut all = vec![];
                    for at in seconds.clone() {
                        let mine = ("WSJT-X", at, (begin..end).contains(&at), D20, mode);
                        let b = ("JTDX", at, false, dial, mode);
                        match (other.is_none_or(|o| o == at), first) {
                            (false, _) => all.push(mine),
                            (true, true) => all.extend([b, mine]),
                            (true, false) => all.extend([mine, b]),
                        }
                    }
                    assert_eq!(own_periods_of(udp_reader(), &all), vec![(D20, period)], "{mode} from {begin}, the other at {other:?} on {dial}, before mine: {first}");
                }
            }
        }
    }
}

#[test]
fn over_udp_two_programs_transmitting_in_different_periods_are_both_marked() {
    for (mode, behind) in [("FT8", 0.0), ("FT8", 1.0), ("FT8", 2.0), ("FT8", 3.0), ("FT4", 0.0), ("FT4", 0.5), ("FT4", 1.5)] {
        let (len, lasts) = if mode == "FT4" { (7.5, 6.0) } else { (15.0, 13.6) };
        for first in [true, false] {
            let mut all = vec![];
            // Both repeat their Status twice a second.
            for t in (8..120).map(|h| f64::from(h) / 2.0) {
                let on = |n: f64| (n * len..n * len + lasts).contains(&t);
                let at = (t - behind).floor() as u64;
                let mut two = [("WSJT-X - A", at, on(1.0), D20, mode), ("WSJT-X - B", at, on(2.0), D40, mode)];
                if first {
                    two.reverse();
                }
                all.extend(two);
            }
            assert_eq!(own_periods_of(udp_reader(), &all), vec![(D20, len), (D40, 2.0 * len)], "{mode}, {behind} s behind, {first}");
        }
    }
}

#[test]
fn over_udp_a_program_gone_while_transmitting_marks_no_later_period() {
    // A is gone at 20 s. B is first seen when under way; A comes back, and goes and comes again.
    let all = [
        ("A", 10, false, D20, "FT8"), ("A", 15, true, D20, "FT8"), ("A", 20, true, D20, "FT8"),
        ("B", 31, true, D40, "FT8"), ("B", 43, false, D40, "FT8"),
        ("A", 50, false, D20, "FT8"), ("A", 60, true, D20, "FT8"), ("A", 65, true, D20, "FT8"),
        ("A", 92, true, D20, "FT8"), ("A", 103, false, D20, "FT8"),
    ];
    assert_eq!(own_periods_of(udp_reader(), &all), vec![(D20, 15.0), (D20, 60.0), (D20, 90.0), (D40, 30.0)]);
}

// The ids come from the network: 16 are remembered, the last heard from.
#[test]
fn over_udp_sixteen_programs_are_remembered() {
    // Mine is not transmitting, and is heard again before each run of `others`, all new ones.
    // Then it begins 3 s before 0:15 by this clock: the next period's if it was seen to begin,
    // else the one the clock says.
    let begun = |others: &[usize]| {
        let ids: Vec<String> = (0..others.iter().sum()).map(|n| format!("WSJT-X - {n}")).collect();
        let (mut all, mut ids) = (vec![], ids.iter());
        for &run in others {
            all.push(("WSJT-X", 5, false, D20, "FT8"));
            all.extend(ids.by_ref().take(run).map(|id| (id.as_str(), 6, false, D40, "FT8")));
        }
        all.push(("WSJT-X", 12, true, D20, "FT8"));
        own_periods_of(udp_reader(), &all)
    };
    assert_eq!(begun(&[15]), vec![(D20, 15.0)], "remembered");
    assert_eq!(begun(&[10, 10]), vec![(D20, 15.0)], "remembered, as it goes on sending");
    assert_eq!(begun(&[16]), vec![(D20, 0.0)], "forgotten");
}

// An end counts whatever the Status that tells it says of the mode and band.
#[test]
fn over_udp_an_end_told_on_another_mode_or_band_ends_the_transmission() {
    for (dial, mode) in [(D20, "MSK144"), (D20, "FT4"), (D40, "FT8"), (13_000_000, "FT8")] {
        let all = [(10, false, D20, "FT8"), (15, true, D20, "FT8"), (18, false, dial, mode), (27, true, D20, "FT8"), (35, false, D20, "FT8")];
        assert_eq!(own_periods(udp_reader(), &all), vec![(D20, 15.0), (D20, 30.0)], "{mode} on {dial}");
    }
}

// With ALL.TXT read on the same computer there is one clock: a Status puts a transmission
// where its line does, however late it began (JTDX begins one up to 13.6 s in).
#[test]
fn reading_all_txt_a_status_puts_a_transmission_where_its_line_does() {
    for at in [0, 5, 11, 12, 13] {
        let mut r = reader("JTDX");
        line(&mut r, &format!("261203_0000{:02}    14.074 Tx FT8      0  0.0 1500 Q0BBB Q0AAA EN52\n", 15 + at));
        let on = |transmitting| status(StatusFields { transmitting, ..Default::default() });
        r.feed(T0 + 14, &on(false));
        r.feed(T0 + 15 + at, &on(true));
        assert_eq!(slots(&r.tick(T0 + 120)), vec![json!({"t":T0 + 15,"tx":true})], "{at} s in");
    }
}
