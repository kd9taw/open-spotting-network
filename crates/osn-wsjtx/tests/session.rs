mod common;
use common::*;
use osn_outcome::{Init, Record, Score};
use osn_wsjtx::Session;

const T0: u64 = 1_796_400_000;

fn tx(text: &str, on: bool) -> Vec<u8> {
    status(StatusFields { dx_call: "K1ABC", tx_enabled: true, transmitting: on, tx_message: Some(text), ..Default::default() })
}

fn call_record(records: &[Record]) -> &osn_outcome::CallRecord {
    match records {
        [Record::Call(c)] => c,
        other => panic!("expected one call record, got {other:?}"),
    }
}

#[test]
fn a_whole_contact_becomes_one_successful_record() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 14, &decode(0, -12, "CQ K1ABC FN42"));
    s.set_score("K1ABC", Score { p: 0.7, shown: true });
    s.feed(T0 + 15, &tx("K1ABC W9XYZ EN52", true));
    s.feed(T0 + 28, &tx("K1ABC W9XYZ EN52", false));
    s.feed(T0 + 44, &decode(0, -5, "W9XYZ K1ABC -09"));
    s.feed(T0 + 45, &tx("K1ABC W9XYZ R-12", true));
    s.feed(T0 + 58, &tx("K1ABC W9XYZ R-12", false));
    s.feed(T0 + 74, &decode(0, -5, "W9XYZ K1ABC RR73"));
    s.feed(T0 + 80, &qso_logged(T0 + 75, "K1ABC", 14_075_200, "FT8", "25", T0 + 15));
    let out = s.tick(T0 + 81);
    let c = call_record(&out);
    assert!(c.ok && c.logged);
    assert_eq!((c.t, c.ntx, c.init, c.snr), (T0 + 15, 2, Init::Me, Some(-12)));
    assert_eq!((c.dx.as_str(), c.band.as_str(), c.mode.as_str(), c.me.as_str()), ("K1ABC", "20m", "FT8", "EN52"));
    assert_eq!((c.p, c.shown, c.app.as_str(), c.call.as_str()), (Some(0.7), Some(true), "companion/0.1", "W9XYZ"));
}

#[test]
fn a_contact_ended_with_73_but_never_logged_is_still_a_success() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 15, &tx("K1ABC W9XYZ EN52", true));
    s.feed(T0 + 28, &tx("K1ABC W9XYZ EN52", false));
    s.feed(T0 + 45, &tx("K1ABC W9XYZ R-12", true));
    s.feed(T0 + 58, &tx("K1ABC W9XYZ R-12", false));
    s.feed(T0 + 74, &decode(0, -5, "W9XYZ K1ABC RR73"));
    let out = s.tick(T0 + 1000);
    let c = call_record(&out);
    assert_eq!((c.ok, c.logged), (true, false));
}

#[test]
fn a_73_they_send_to_someone_else_is_not_my_contact() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 15, &tx("K1ABC W9XYZ EN52", true));
    s.feed(T0 + 28, &tx("K1ABC W9XYZ EN52", false));
    s.feed(T0 + 45, &tx("K1ABC W9XYZ EN52", true));
    s.feed(T0 + 58, &tx("K1ABC W9XYZ EN52", false));
    s.feed(T0 + 74, &decode(0, -5, "K9ZZZ K1ABC RR73"));
    assert!(!call_record(&s.tick(T0 + 1000)).ok);
}

#[test]
fn status_messages_repeated_during_one_transmission_count_once() {
    let mut s = Session::new("companion/0.1");
    for (dt, on) in [(0, true), (3, true), (9, true), (13, false), (30, true), (43, false)] {
        s.feed(T0 + dt, &tx("K1ABC W9XYZ EN52", on));
    }
    assert_eq!(call_record(&s.tick(T0 + 1000)).ntx, 2);
}

#[test]
fn a_station_answering_my_cq_is_marked_so() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &tx("CQ W9XYZ EN52", true));
    s.feed(T0 + 13, &tx("CQ W9XYZ EN52", false));
    s.feed(T0 + 29, &decode(0, -8, "W9XYZ K1ABC FN42"));
    s.feed(T0 + 30, &tx("K1ABC W9XYZ -08", true));
    s.feed(T0 + 43, &tx("K1ABC W9XYZ -08", false));
    s.feed(T0 + 60, &tx("K1ABC W9XYZ RR73", true));
    let out = s.tick(T0 + 1000);
    assert_eq!(call_record(&out).init, Init::Cq);
    assert!(!out[0].counts());
}

#[test]
fn free_text_and_cq_are_not_calls_to_anyone() {
    let mut s = Session::new("companion/0.1");
    for (dt, text) in [(0, "CQ W9XYZ EN52"), (30, "TNX BOB 73 GL"), (60, "CQ DX W9XYZ EN52")] {
        s.feed(T0 + dt, &tx(text, true));
        s.feed(T0 + dt + 13, &tx(text, false));
    }
    assert!(s.tick(T0 + 2000).is_empty());
}

#[test]
fn an_older_wsjtx_without_the_text_falls_back_to_the_dx_call_and_says_so() {
    let old = |on| status(StatusFields { dx_call: "K1ABC", tx_enabled: true, transmitting: on, tx_message: None, ..Default::default() });
    let mut s = Session::new("companion/0.1");
    for (dt, on) in [(0, true), (13, false), (30, true), (43, false)] {
        s.feed(T0 + dt, &old(on));
    }
    let out = s.tick(T0 + 1000);
    let c = call_record(&out);
    assert_eq!((c.dx.as_str(), c.ntx, c.app.as_str()), ("K1ABC", 2, "companion/0.1+dxcall"));
}

#[test]
fn modes_other_than_ft8_and_ft4_are_left_alone() {
    let wspr = |on| status(StatusFields { mode: "WSPR", dx_call: "K1ABC", transmitting: on, tx_message: Some("K1ABC W9XYZ EN52"), ..Default::default() });
    let mut s = Session::new("companion/0.1");
    for (dt, on) in [(0, true), (110, false), (240, true), (350, false)] {
        s.feed(T0 + dt, &wspr(on));
    }
    assert!(s.tick(T0 + 2000).is_empty());
}

#[test]
fn it_lists_the_stations_lately_decoded_for_scoring() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 1, &decode(0, -12, "CQ K1ABC FN42"));
    s.feed(T0 + 2, &decode(0, -3, "JA1ZZZ DL1XYZ JO62"));
    s.feed(T0 + 3, &decode(0, -3, "CQ K1ABC FN42"));
    assert_eq!(s.recent_calls(T0 + 10), ["DL1XYZ", "K1ABC"]);
    assert_eq!(s.recent_calls(T0 + 400), Vec::<String>::new());
    assert_eq!(s.station(), Some(("W9XYZ".to_string(), "EN52".to_string(), "20m", "FT8".to_string())));
}

#[test]
fn each_listed_station_carries_the_db_of_its_latest_decode_at_most_300_seconds_old() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0, &decode(0, -12, "CQ K1ABC FN42"));
    s.feed(T0 + 30, &decode(0, -3, "K9ZZZ K1ABC/P R-05"));
    s.feed(T0 + 60, &decode(0, 7, "JA1ZZZ DL1XYZ JO62"));
    assert_eq!(s.recent_decodes(T0 + 61), [("DL1XYZ".to_string(), 7), ("K1ABC".to_string(), -3)]);
    assert_eq!(s.recent_decodes(T0 + 330), [("DL1XYZ".to_string(), 7), ("K1ABC".to_string(), -3)], "300 seconds old");
    assert_eq!(s.recent_decodes(T0 + 331), [("DL1XYZ".to_string(), 7)], "301 seconds old");
    s.tick(T0 + 331);
    assert_eq!(s.recent_calls(T0 + 331), ["DL1XYZ"]);
}

#[test]
fn a_band_or_mode_change_lists_only_stations_decoded_on_the_new_band_and_mode() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.feed(T0 + 1, &decode(0, -12, "CQ K1ABC FN42"));
    s.feed(T0 + 10, &status(StatusFields { dial_hz: 7_074_000, ..Default::default() }));
    assert_eq!(s.recent_decodes(T0 + 11), [], "nothing heard on 40 m yet");
    s.feed(T0 + 20, &decode(0, -20, "CQ DL1XYZ JO62"));
    s.feed(T0 + 20, &decode(0, -21, "CQ K1ABC FN42"));
    assert_eq!(s.recent_decodes(T0 + 21), [("DL1XYZ".to_string(), -20), ("K1ABC".to_string(), -21)]);
    s.feed(T0 + 30, &status(StatusFields { mode: "FT4", dial_hz: 7_047_500, ..Default::default() }));
    assert_eq!(s.recent_calls(T0 + 31), Vec::<String>::new(), "nothing heard on 40 m FT4 yet");
    s.feed(T0 + 40, &status(StatusFields::default()));
    assert_eq!(s.recent_decodes(T0 + 41), [("K1ABC".to_string(), -12)], "back on 20 m FT8: its own dB, not 40 m's");
}

#[test]
fn the_station_being_called_is_the_one_the_transmit_message_is_addressed_to() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    assert_eq!(s.calling(), None);
    s.feed(T0 + 1, &status(StatusFields { dx_call: "K1ABC/P", tx_enabled: true, tx_message: Some("K1ABC/P W9XYZ EN52"), ..Default::default() }));
    assert_eq!(s.calling().as_deref(), Some("K1ABC"));
    s.feed(T0 + 2, &status(StatusFields { dx_call: "K1ABC", tx_enabled: true, tx_message: Some("CQ W9XYZ EN52"), ..Default::default() }));
    assert_eq!(s.calling(), None, "calling CQ with an old DX call still set");
    s.feed(T0 + 3, &status(StatusFields { dx_call: "DL1XYZ", tx_message: None, ..Default::default() }));
    assert_eq!(s.calling().as_deref(), Some("DL1XYZ"), "a WSJT-X too old to say: the DX call");
    s.feed(T0 + 4, &status(StatusFields { mode: "WSPR", dx_call: "DL1XYZ", tx_message: Some("DL1XYZ W9XYZ EN52"), ..Default::default() }));
    assert_eq!(s.calling(), None);
}

#[test]
fn rubbish_on_the_port_is_ignored() {
    let mut s = Session::new("companion/0.1");
    s.feed(T0, b"not wsjt-x");
    s.feed(T0, &decode(0, -12, "CQ K1ABC FN42")); // a decode before any status: no band yet
    assert!(s.tick(T0 + 2000).is_empty());
}

#[test]
fn a_forgotten_score_is_not_recorded() {
    let mut s = Session::new("osn-companion/0.1");
    s.feed(T0, &status(StatusFields::default()));
    s.set_score("K1ABC", Score { p: 0.7, shown: true });
    s.forget_score("K1ABC/P");
    s.feed(T0 + 15, &tx("K1ABC W9XYZ EN52", true));
    s.feed(T0 + 28, &tx("K1ABC W9XYZ EN52", false));
    s.feed(T0 + 45, &tx("K1ABC W9XYZ EN52", true));
    let out = s.tick(T0 + 2000);
    assert_eq!((call_record(&out).p, call_record(&out).shown), (None, None));
}
