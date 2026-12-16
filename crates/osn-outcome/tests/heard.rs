//! The `heard` record: what a station's radio decoded, batched once a minute per band and
//! mode (decisions 160 and 167, of 2026-12-12).

use osn_outcome::heard::{HeardBatch, HeardBuilder, HeardDecode, PowerSrc, TxSent};
use serde_json::{json, Value};

/// 2026-12-03 00:00:00 UTC: a midnight, and a slot edge for both modes.
const T0: u64 = 1_796_256_000;
const D20: u64 = 14_074_000;

fn builder() -> HeardBuilder {
    HeardBuilder::new("q0aaa/p", "en52wa", "OSN Companion 0.4.0", "WSJT-X")
}

fn dec(df: u32, snr: i32, dt: f32, msg: &str) -> HeardDecode {
    HeardDecode { df, snr, dt, msg: msg.into(), ap: false, lowq: false }
}

/// A decode in the FT8 slot starting at `t`, on 20 m.
fn heard(b: &mut HeardBuilder, t: u64) {
    b.decoded(t, "20m", D20, "FT8", dec(1234, -12, 0.3, "CQ Q0BBB FN42"));
}

fn json(batches: &[HeardBatch]) -> Vec<Value> {
    batches.iter().map(|b| serde_json::to_value(b).unwrap()).collect()
}

/// Each slot of the one batch `batches` holds, as JSON.
fn slots(batches: &[HeardBatch]) -> Vec<Value> {
    assert_eq!(batches.len(), 1, "{:?}", json(batches));
    json(batches)[0]["slots"].as_array().unwrap().clone()
}

fn times(slots: &[Value]) -> Vec<u64> {
    slots.iter().map(|s| s["t"].as_u64().unwrap()).collect()
}

// Promise 2: the wire shape, own callsign without suffix, four-character locator.
#[test]
fn a_batch_has_the_designs_shape() {
    let mut b = builder();
    b.decoded(T0, "20m", D20, "FT8", dec(1234, -12, 0.3, "CQ Q0BBB FN42"));
    b.decoded(T0, "20m", D20, "FT8", dec(310, 4, -1.0, "Q0AAA Q0CCC JO62"));
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    let out = b.tick(T0 + 60);
    assert_eq!(
        json(&out),
        vec![json!({"v":1,"kind":"heard","call":"Q0AAA","me":"EN52","app":"OSN Companion 0.4.0",
            "src":"WSJT-X","band":"20m","dial":D20,"mode":"FT8",
            "slots":[{"t":T0,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0BBB FN42"},
                                   {"df":310,"snr":4,"dt":-1.0,"msg":"Q0AAA Q0CCC JO62"}]},
                     {"t":T0 + 15,"tx":true}]})]
    );
}

// Promise 2: one batch per band and mode.
#[test]
fn batches_are_grouped_by_band_and_mode() {
    let mut b = builder();
    heard(&mut b, T0);
    b.decoded(T0, "20m", 14_080_000, "FT4", dec(800, -3, 0.1, "CQ Q0DDD EN61"));
    b.decoded(T0, "40m", 7_074_000, "FT8", dec(900, -20, 0.5, "CQ Q0EEE EM10"));
    heard(&mut b, T0 + 15);
    let mut got: Vec<(String, String, u64, usize)> = json(&b.tick(T0 + 60))
        .iter()
        .map(|v| (v["band"].as_str().unwrap().into(), v["mode"].as_str().unwrap().into(), v["dial"].as_u64().unwrap(), v["slots"].as_array().unwrap().len()))
        .collect();
    got.sort();
    assert_eq!(
        got,
        vec![("20m".into(), "FT4".into(), 14_080_000, 1), ("20m".into(), "FT8".into(), D20, 2), ("40m".into(), "FT8".into(), 7_074_000, 1)]
    );
}

// Promise 2: once a minute, and a slot is sent once, whole, after it has closed.
#[test]
fn batches_go_once_a_minute_with_each_slot_whole_and_once() {
    let mut b = builder();
    heard(&mut b, T0);
    heard(&mut b, T0 + 45);
    // At T0 + 60 a decode of T0 + 30 or T0 + 45 may still come: they wait. T0 + 15 is
    // inferred empty, and closed.
    assert_eq!(times(&slots(&b.tick(T0 + 60))), vec![T0, T0 + 15]);
    b.decoded(T0 + 45, "20m", D20, "FT8", dec(1500, -8, 0.2, "Q0CCC Q0BBB -08"));
    heard(&mut b, T0 + 60);
    assert!(b.tick(T0 + 90).is_empty(), "less than a minute since the last batch");
    let s = slots(&b.tick(T0 + 120));
    assert_eq!(times(&s), vec![T0 + 30, T0 + 45, T0 + 60]);
    assert_eq!(s[1]["dec"].as_array().unwrap().len(), 2, "a late decode joins its slot");
    assert!(b.tick(T0 + 600).is_empty(), "each slot is sent once");
}

// Promise 2: FT8 and FT4 only.
#[test]
fn only_ft8_and_ft4_are_sent() {
    let mut b = builder();
    for mode in ["JT65", "WSPR", "FST4", "MSK144", "Q65", "ft8"] {
        b.decoded(T0, "20m", D20, mode, dec(1500, -10, 0.1, "CQ Q0BBB FN42"));
        b.transmitted(T0 + 15, "20m", D20, mode);
        b.listened(T0 + 30, "20m", D20, mode);
    }
    assert!(b.tick(T0 + 120).is_empty());
}

// Promise 2: own transmissions are a flag, with nothing of what was sent.
#[test]
fn a_transmission_is_a_flag_on_its_slot_and_nothing_else() {
    let mut b = builder();
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    let s = slots(&b.tick(T0 + 60));
    assert_eq!(s, vec![json!({"t":T0 + 15,"tx":true})]);
}

// Promise 2: dt as WSJT-X prints it, to a tenth of a second.
#[test]
fn dt_is_sent_to_a_tenth_of_a_second() {
    let mut b = builder();
    b.decoded(T0, "20m", D20, "FT8", dec(1234, -12, 0.31, "CQ Q0BBB FN42"));
    b.decoded(T0, "20m", D20, "FT8", dec(1234, -12, -0.26, "CQ Q0CCC FN42"));
    let s = slots(&b.tick(T0 + 60));
    let dts: Vec<f64> = s[0]["dec"].as_array().unwrap().iter().map(|d| d["dt"].as_f64().unwrap()).collect();
    assert_eq!(dts, vec![0.3, -0.3]);
}

// Promise 3: from files alone, an empty slot is claimed only inside a gap of 2 minutes or
// less between two decoded slots on the same dial, and is marked inferred.
#[test]
fn empty_slots_inside_a_short_gap_are_inferred() {
    let mut b = builder();
    heard(&mut b, T0);
    heard(&mut b, T0 + 60);
    let s = slots(&b.tick(T0 + 120));
    assert_eq!(times(&s), vec![T0, T0 + 15, T0 + 30, T0 + 45, T0 + 60]);
    for empty in &s[1..4] {
        assert_eq!(empty, &json!({"t":empty["t"],"dec":[],"inf":true}));
    }
    assert!(s[0].get("inf").is_none() && s[4].get("inf").is_none());
}

#[test]
fn a_gap_of_exactly_two_minutes_is_inferred_and_a_longer_one_is_not() {
    let mut b = builder();
    heard(&mut b, T0);
    heard(&mut b, T0 + 120);
    assert_eq!(times(&slots(&b.tick(T0 + 165))), (0..=8).map(|k| T0 + 15 * k).collect::<Vec<_>>());

    let mut b = builder();
    heard(&mut b, T0);
    heard(&mut b, T0 + 135);
    assert_eq!(times(&slots(&b.tick(T0 + 180))), vec![T0, T0 + 135], "unknown, so absent");
}

#[test]
fn silence_before_the_first_or_after_the_last_decode_is_unknown() {
    let mut b = builder();
    heard(&mut b, T0 + 30);
    assert_eq!(times(&slots(&b.tick(T0 + 300))), vec![T0 + 30]);
}

#[test]
fn nothing_is_inferred_across_a_change_of_dial() {
    let mut b = builder();
    heard(&mut b, T0);
    b.decoded(T0 + 45, "20m", 14_075_000, "FT8", dec(1500, -10, 0.1, "CQ Q0BBB FN42"));
    let all: Vec<u64> = json(&b.tick(T0 + 120)).iter().flat_map(|v| times(v["slots"].as_array().unwrap())).collect();
    assert_eq!(all.len(), 2, "{all:?}");
}

#[test]
fn a_transmission_inside_a_gap_stays_a_transmission() {
    let mut b = builder();
    heard(&mut b, T0);
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    heard(&mut b, T0 + 45);
    let s = slots(&b.tick(T0 + 120));
    assert_eq!(s[1], json!({"t":T0 + 15,"tx":true}));
    assert_eq!(s[2], json!({"t":T0 + 30,"dec":[],"inf":true}));
}

#[test]
fn ft4_gaps_are_filled_on_its_seven_and_a_half_second_grid() {
    let mut b = builder();
    b.decoded(T0, "20m", 14_080_000, "FT4", dec(800, -3, 0.1, "CQ Q0DDD EN61"));
    b.decoded(T0 + 30, "20m", 14_080_000, "FT4", dec(800, -3, 0.1, "CQ Q0DDD EN61"));
    // The true starts, as the server's check wants them, though WSJT-X stamps :07.5 as :07.
    let t: Vec<f64> = slots(&b.tick(T0 + 60)).iter().map(|s| s["t"].as_f64().unwrap()).collect();
    let t0 = T0 as f64;
    assert_eq!(t, vec![t0, t0 + 7.5, t0 + 15.0, t0 + 22.5, t0 + 30.0]);
}

// Promise 3: with UDP showing the program decoding, an empty slot is observed: no `inf`.
#[test]
fn an_empty_slot_the_program_was_seen_decoding_is_observed() {
    let mut b = builder();
    b.listened(T0 + 15, "20m", D20, "FT8");
    assert_eq!(slots(&b.tick(T0 + 60)), vec![json!({"t":T0 + 15,"dec":[]})]);
}

#[test]
fn with_udp_evidence_a_slot_without_it_is_not_inferred() {
    let mut b = builder();
    b.listened(T0, "20m", D20, "FT8");
    heard(&mut b, T0);
    b.listened(T0 + 15, "20m", D20, "FT8");
    // T0 + 30: no Status said the program was decoding; perhaps Monitor was off.
    b.listened(T0 + 45, "20m", D20, "FT8");
    heard(&mut b, T0 + 45);
    let s = slots(&b.tick(T0 + 120));
    assert_eq!(times(&s), vec![T0, T0 + 15, T0 + 45]);
    assert!(s.iter().all(|s| s.get("inf").is_none()));
}

#[test]
fn a_transmission_outranks_being_seen_decoding() {
    let mut b = builder();
    b.listened(T0 + 15, "20m", D20, "FT8");
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    assert_eq!(slots(&b.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true})]);
}

// The server refuses a slot with both `tx` and `dec` (src/heard.ts): a transmitting slot
// says only that.
#[test]
fn a_transmitting_slot_carries_no_decodes() {
    let mut b = builder();
    heard(&mut b, T0 + 15);
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    assert_eq!(slots(&b.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true})]);
}

// The server refuses a whole batch for one field out of its range, so such a decode is
// left out here, and the rest of its slot is sent.
#[test]
fn a_decode_the_server_would_refuse_is_left_out() {
    let mut b = builder();
    heard(&mut b, T0);
    for d in [dec(6001, -10, 0.1, "CQ Q0BBB FN42"), dec(1500, -41, 0.1, "CQ Q0BBB FN42"), dec(1500, 61, 0.1, "CQ Q0BBB FN42"),
              dec(1500, -10, 5.1, "CQ Q0BBB FN42"), dec(1500, -10, -5.1, "CQ Q0BBB FN42"), dec(1500, -10, 0.1, ""),
              dec(1500, -10, 0.1, &"A".repeat(41)), dec(1500, -10, 0.1, "CQ Q0BBB \u{e9}"), dec(1500, -10, 0.1, "CQ\tQ0BBB")] {
        b.decoded(T0, "20m", D20, "FT8", d);
    }
    b.decoded(T0, "20m", D20, "FT8", dec(6000, 60, -5.0, &"A".repeat(40)));
    let s = slots(&b.tick(T0 + 60));
    assert_eq!(s[0]["dec"].as_array().unwrap().len(), 2, "{s:?}");
}

#[test]
fn a_slot_holds_at_most_150_decodes() {
    let mut b = builder();
    for k in 0..160 {
        b.decoded(T0, "20m", D20, "FT8", dec(100 + k, -10, 0.1, "CQ Q0BBB FN42"));
    }
    assert_eq!(slots(&b.tick(T0 + 60))[0]["dec"].as_array().unwrap().len(), 150);
}

#[test]
fn a_batch_holds_at_most_40_slots() {
    let mut b = builder();
    for k in 0..50 {
        b.transmitted(T0 + 15 * k, "20m", D20, "FT8");
    }
    let out = json(&b.tick(T0 + 3600));
    let sizes: Vec<usize> = out.iter().map(|v| v["slots"].as_array().unwrap().len()).collect();
    assert_eq!(sizes, vec![40, 10]);
}

// The decoder's marks are flags on the decode, sent only when set (team lead, 2026-12-12).
#[test]
fn the_decoders_marks_are_flags_sent_only_when_set() {
    let mut b = builder();
    b.decoded(T0, "20m", D20, "FT8", HeardDecode { ap: true, ..dec(1234, -12, 0.3, "Q0AAA Q0BBB RR73") });
    b.decoded(T0, "20m", D20, "FT8", HeardDecode { lowq: true, ..dec(1500, -20, 0.1, "CQ Q0CCC FN42") });
    b.decoded(T0, "20m", D20, "FT8", dec(900, -5, 0.0, "CQ Q0DDD EM10"));
    let s = slots(&b.tick(T0 + 60));
    assert_eq!(
        s[0]["dec"],
        json!([{"df":1234,"snr":-12,"dt":0.3,"msg":"Q0AAA Q0BBB RR73","ap":true},
               {"df":1500,"snr":-20,"dt":0.1,"msg":"CQ Q0CCC FN42","lowq":true},
               {"df":900,"snr":-5,"dt":0.0,"msg":"CQ Q0DDD EM10"}])
    );
}

// Review finding 2: the server refuses a whole batch holding a slot more than seven days
// old or more than ten minutes ahead (src/heard.ts). Such slots are dropped and counted;
// one at either edge is kept.
#[test]
fn slots_outside_the_servers_window_are_dropped_and_counted() {
    let mut b = builder();
    let now = T0 + 60;
    heard(&mut b, now - 7 * 86400);
    heard(&mut b, now - 7 * 86400 - 15);
    heard(&mut b, T0);
    heard(&mut b, now + 600 + 15);
    heard(&mut b, now + 600);
    assert_eq!(times(&slots(&b.tick(now))), vec![now - 7 * 86400, T0]);
    assert_eq!(b.out_of_window(), 2);
    assert_eq!(times(&slots(&b.tick(now + 600 + 45))), vec![now + 600], "kept until it closed");
    assert_eq!(b.out_of_window(), 2);
}

// Review finding 3: a slot waits a whole slot after it ends, so a decode read late is sent
// in it and a slot seen decoding is not first sent empty.
#[test]
fn a_slot_waits_a_whole_slot_after_it_ends() {
    let mut b = builder();
    b.listened(T0, "20m", D20, "FT8");
    assert!(b.tick(T0 + 44).is_empty(), "T0's slot ended at T0 + 15; a decode can still come");
    heard(&mut b, T0);
    assert_eq!(slots(&b.tick(T0 + 105)), vec![json!({"t":T0,"dec":[{"df":1234,"snr":-12,"dt":0.3,"msg":"CQ Q0BBB FN42"}]})]);
}

fn sent(msg: &str, df: u32) -> TxSent {
    TxSent { msg: Some(msg.into()), df: Some(df), power: None }
}

// Decision 202 (rev 54), with decision 212's answer 3: a transmitting slot carries what was
// sent only while the client says so ("Send contact outcomes" on in the Companion).
#[test]
fn a_transmitting_slot_carries_what_was_sent_only_when_turned_on() {
    let mut b = builder();
    b.transmitted_with(T0 + 15, "20m", D20, "FT8", sent("Q0BBB Q0AAA EN52", 1500));
    assert_eq!(slots(&b.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true})], "off unless turned on");

    let mut b = builder();
    b.set_tx_text(true);
    let typed = TxSent { power: Some((25.0, PowerSrc::Typed)), ..sent("Q0BBB Q0AAA EN52", 1500) };
    b.transmitted_with(T0 + 15, "20m", D20, "FT8", typed);
    b.transmitted_with(T0 + 45, "20m", D20, "FT8", TxSent { power: Some((100.0, PowerSrc::Radio)), ..TxSent::default() });
    assert_eq!(
        slots(&b.tick(T0 + 120)),
        vec![
            json!({"t":T0 + 15,"tx":true,"msg":"Q0BBB Q0AAA EN52","df":1500,"powerW":25.0,"powerSrc":"typed"}),
            json!({"t":T0 + 45,"tx":true,"powerW":100.0,"powerSrc":"radio"}),
        ]
    );
}

#[test]
fn the_first_transmission_in_a_slot_says_what_was_sent() {
    let mut b = builder();
    b.set_tx_text(true);
    b.transmitted(T0 + 15, "20m", D20, "FT8");
    b.transmitted_with(T0 + 15, "20m", D20, "FT8", sent("Q0BBB Q0AAA EN52", 1500));
    b.transmitted_with(T0 + 15, "20m", D20, "FT8", sent("Q0BBB Q0AAA R-05", 1600));
    assert_eq!(slots(&b.tick(T0 + 60)), vec![json!({"t":T0 + 15,"tx":true,"msg":"Q0BBB Q0AAA EN52","df":1500})]);
}

#[test]
fn turned_off_what_was_sent_and_not_yet_given_is_dropped() {
    let mut b = builder();
    b.set_tx_text(true);
    b.transmitted_with(T0 + 15, "20m", D20, "FT8", sent("Q0BBB Q0AAA EN52", 1500));
    b.set_tx_text(false);
    b.transmitted_with(T0 + 30, "20m", D20, "FT8", sent("Q0BBB Q0AAA R-05", 1500));
    assert_eq!(slots(&b.tick(T0 + 120)), vec![json!({"t":T0 + 15,"tx":true}), json!({"t":T0 + 30,"tx":true})]);
}

#[test]
fn a_value_the_server_would_refuse_is_left_out_of_a_transmitting_slot() {
    let mut b = builder();
    b.set_tx_text(true);
    let bad = TxSent { msg: Some("X".repeat(41)), df: Some(6001), power: Some((2000.5, PowerSrc::Typed)) };
    b.transmitted_with(T0 + 15, "20m", D20, "FT8", bad);
    let odd = TxSent { msg: Some("Q0BBB Q0AAA é".into()), df: Some(6000), power: Some((0.001, PowerSrc::Typed)) };
    b.transmitted_with(T0 + 30, "20m", D20, "FT8", odd);
    let empty = TxSent { msg: Some(String::new()), df: None, power: None };
    b.transmitted_with(T0 + 45, "20m", D20, "FT8", empty);
    assert_eq!(
        slots(&b.tick(T0 + 120)),
        vec![json!({"t":T0 + 15,"tx":true}), json!({"t":T0 + 30,"tx":true,"df":6000}), json!({"t":T0 + 45,"tx":true})]
    );
}
