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

// Decision 210: a 6-character locator in my own transmitted message is cut to 4 characters,
// wherever it stands in the message (the reviewer's probes of 8cabdca are the first rows).
// Spared only when the word is my own callsign or the call being worked, or a hashed <call>
// (review of 49bfa75: "JO22OI Q0TEST" went out whole when word 1 was spared by its place, so
// the call being worked comes from what the station was doing, never from the message alone).
// Never another word: RR73, reports, 4-character grids.
#[test]
fn a_six_character_locator_in_my_message_is_cut_to_four() {
    for (me, worked, given, sent) in [
        ("Q0ABC", "", "Q2DX JO22OI", "Q2DX JO22"),
        ("Q0ABC", "", "Q0TEST JO22OI", "Q0TEST JO22"),
        ("Q0ABC", "", "JO22OI 100W", "JO22 100W"),
        ("Q0ABC", "", "CQ JO22OI", "CQ JO22"),
        ("Q0ABC", "", "QTH JO22OI.", "QTH JO22."),
        ("Q0ABC", "", "QTH JO22OI45", "QTH JO22"),
        ("Q0ABC", "", "QTH JO22OI45AB", "QTH JO22"),
        ("Q0ABC", "", "JO22OI/JO22OJ?", "JO22/JO22?"),
        ("Q0ABC", "", "Q2DX JO22OI 73", "Q2DX JO22 73"),
        ("Q0ABC", "", "Q0TEST Q0ABC JO22OI", "Q0TEST Q0ABC JO22"),
        ("Q0ABC", "", "Q0TEST Q0ABC R 570001 JO22OI", "Q0TEST Q0ABC R 570001 JO22"),
        ("Q0ABC", "", "<Q0TEST> <Q0ABC> R 570001 JO22OI", "<Q0TEST> <Q0ABC> R 570001 JO22"),
        ("Q0ABC", "", "Q0TEST/P Q0ABC/P JO22OI", "Q0TEST/P Q0ABC/P JO22"),
        ("Q0ABC", "", "TNX JO22OI 73", "TNX JO22 73"),
        ("Q0ABC", "", "JO22OI 73", "JO22 73"),
        ("Q0ABC", "", "CQ TEST Q0ABC JO22OI", "CQ TEST Q0ABC JO22"),
        ("Q0ABC", "", "Q0TEST Q0ABC jo22oi", "Q0TEST Q0ABC jo22"),
        ("Q0ABC", "", "Q0TEST Q0ABC RR73AB", "Q0TEST Q0ABC RR73"),
        ("Q0ABC", "", "TNX  JO22OI", "TNX  JO22"),
        ("Q0TEST", "", "JO22OI Q0TEST", "JO22 Q0TEST"),
        ("Q0TEST", "", "JO22OI Q0TEST 73", "JO22 Q0TEST 73"),
        // A station shaped as a locator that is not the one being worked loses detail, never
        // location; my own call is kept.
        ("Q0ABC", "", "HF22AB Q0ABC JO22OI", "HF22 Q0ABC JO22"),
        ("Q0ABC", "", "AR00AX Q0ABC RR00AA", "AR00 Q0ABC RR00"),
        ("HF22AB", "", "CQ HF22AB", "CQ HF22AB"),
        ("HF22AB", "", "CQ DX HF22AB JO22OI", "CQ DX HF22AB JO22"),
        ("HF22AB", "", "Q0TEST HF22AB -10", "Q0TEST HF22AB -10"),
        ("HF22AB", "", "Q0TEST <HF22AB/P> RR73", "Q0TEST <HF22AB/P> RR73"),
        // Callsigns shaped as locators (cty.dat: RP Victory-Day calls, GB22GD, RA27AA,
        // PA38MW/LH): my own call and the call being worked are never cut, whole or around a
        // '/'; nothing inside <...> (a hashed callsign) is cut. The Nexus team's examples first.
        ("RP80AB", "", "CQ RP80AB KO85", "CQ RP80AB KO85"),
        ("W9XYZ", "", "<GB22GD> W9XYZ RR73", "<GB22GD> W9XYZ RR73"),
        ("Q0TEST", "", "<JO22OI> Q0TEST", "<JO22OI> Q0TEST"),
        ("W9XYZ", "", "W9XYZ <RA27AA> -05", "W9XYZ <RA27AA> -05"),
        ("W9XYZ", "", "<RP80AB/P> W9XYZ R-05", "<RP80AB/P> W9XYZ R-05"),
        ("W9XYZ", "RP80AB", "RP80AB W9XYZ EN52", "RP80AB W9XYZ EN52"),
        ("W9XYZ", "GB22GD", "GB22GD W9XYZ R-05", "GB22GD W9XYZ R-05"),
        ("W9XYZ", "RP80AB", "RP80AB/P W9XYZ RR73", "RP80AB/P W9XYZ RR73"),
        ("W9XYZ", "RP80AB/P", "RP80AB W9XYZ 73", "RP80AB W9XYZ 73"),
        ("W9XYZ", "PA38MW/LH", "PA38MW/LH W9XYZ EN52", "PA38MW/LH W9XYZ EN52"),
        ("W9XYZ", "RP80AB", "RP80AB W9XYZ JO22OI", "RP80AB W9XYZ JO22"),
        ("W9XYZ", "RP80AB", "RA27AA W9XYZ EN52", "RA27 W9XYZ EN52"),
        ("RP80AB/P", "", "Q0TEST RP80AB -10", "Q0TEST RP80AB -10"),
        ("RP80AB", "", "CQ RP80AB/P KO85", "CQ RP80AB/P KO85"),
        ("PA38MW/LH", "", "CQ PA38MW/LH JO22", "CQ PA38MW/LH JO22"),
        ("PA38MW/LH", "", "Q0TEST PA38MW/LH JO22OI", "Q0TEST PA38MW/LH JO22"),
        ("GB22GD", "RA27AA", "RA27AA GB22GD R-05", "RA27AA GB22GD R-05"),
        // Around '/', a locator part is cut unless it is the own or worked call itself
        // (review of ecf566c).
        ("Q0TEST", "", "JO22OI/Q0TEST", "JO22/Q0TEST"),
        ("K1AB", "", "K1AB/JO22OI45", "K1AB/JO22"),
        ("K1AB", "", "JO22OI45/K1AB", "JO22/K1AB"),
        ("Q0ABC", "Q2DX", "Q2DX/JO22OI45", "Q2DX/JO22"),
        ("RP80AB", "", "RP80AB/JO22OI", "RP80AB/JO22"),
        ("W9XYZ", "RP80AB", "JO22OI/RP80AB", "JO22/RP80AB"),
        // Free text is still cut, also while working a station.
        ("W9XYZ", "Q2DX", "QTH JO22OI", "QTH JO22"),
        ("Q0TEST", "Q2DX", "JO22OI Q0TEST", "JO22 Q0TEST"),
        // Unchanged: no locator of 6 characters or more in it.
        ("Q0ABC", "", "Q0TEST Q0ABC JO22", "Q0TEST Q0ABC JO22"),
        ("Q0ABC", "", "CQ Q0ABC EN52", "CQ Q0ABC EN52"),
        ("Q0ABC", "", "Q0TEST Q0ABC RR73", "Q0TEST Q0ABC RR73"),
        ("Q0ABC", "", "Q0TEST Q0ABC R-05", "Q0TEST Q0ABC R-05"),
        ("Q0ABC", "", "Q0TEST Q0ABC 73", "Q0TEST Q0ABC 73"),
        ("Q0ABC", "", "Q0TEST Q0ABC JO22OIX", "Q0TEST Q0ABC JO22OIX"),
        ("Q0ABC", "", "Q0TEST Q0ABC JS22OI", "Q0TEST Q0ABC JS22OI"),
        ("Q0ABC", "", "Q0TEST Q0ABC JO22OY", "Q0TEST Q0ABC JO22OY"),
        ("Q0ABC", "", "Q0TEST Q0ABC JO2AOI", "Q0TEST Q0ABC JO2AOI"),
    ] {
        assert_eq!(cut_locators(given, me, worked), sent, "{me} working {worked}: {given}");
    }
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
