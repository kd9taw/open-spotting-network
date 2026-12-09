use osn_outcome::{base_call, is_amateur_call, Init, Record, Score, Tracker};

const BAND: &str = "20m";
const MODE: &str = "FT8";

fn tracker() -> Tracker {
    Tracker::new("w9xyz/p", "EN52", "test/0")
}

fn calls(records: &[Record]) -> Vec<&osn_outcome::CallRecord> {
    records.iter().filter_map(|r| match r { Record::Call(c) => Some(c), _ => None }).collect()
}

/// Two transmissions to K1ABC, 30 s apart, starting at `t`.
fn call_twice(tr: &mut Tracker, t: u64) {
    tr.on_tx(t, "K1ABC", BAND, MODE, None);
    tr.on_tx(t + 30, "K1ABC", BAND, MODE, None);
}

#[test]
fn a_call_that_is_logged_within_ten_minutes_succeeds() {
    let mut tr = tracker();
    tr.on_decode(990, "K1ABC", -12, false, BAND);
    call_twice(&mut tr, 1000);
    tr.on_logged(1090, "K1ABC", BAND, MODE);
    let out = tr.tick(1100);
    let c = calls(&out);
    assert_eq!(c.len(), 1);
    assert!(c[0].ok);
    assert_eq!((c[0].t, c[0].ntx, c[0].snr, c[0].snr_age), (1000, 2, Some(-12), Some(10)));
    assert_eq!((c[0].dx.as_str(), c[0].me.as_str(), c[0].init), ("K1ABC", "EN52", Init::Me));
    assert!(tr.tick(5000).is_empty(), "an attempt is reported once");
}

// Decision 40: a contact the operator never logs is still a contact.
#[test]
fn a_call_they_end_with_73_succeeds_without_a_log_and_says_it_was_not_logged() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    tr.on_sign_off(1090, "k1abc/p", BAND, MODE);
    // The log entry usually follows the 73, so the record waits for it.
    assert!(tr.tick(1100).is_empty());
    let out = tr.tick(1900);
    let c = calls(&out);
    assert_eq!((c.len(), c[0].ok, c[0].logged), (1, true, false));
}

#[test]
fn a_73_followed_by_the_log_entry_is_a_logged_success() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    tr.on_sign_off(1090, "K1ABC", BAND, MODE);
    tr.on_logged(1095, "K1ABC", BAND, MODE);
    let out = tr.tick(1100);
    assert_eq!((calls(&out)[0].ok, calls(&out)[0].logged), (true, true));
}

#[test]
fn a_73_after_ten_minutes_or_on_another_band_does_not_count() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    tr.on_sign_off(1601, "K1ABC", BAND, MODE);
    tr.on_sign_off(1090, "K1ABC", "40m", MODE);
    let out = tr.tick(1900);
    assert_eq!((calls(&out)[0].ok, calls(&out)[0].logged), (false, false));
}

#[test]
fn a_call_with_no_contact_fails_once_a_late_log_can_no_longer_arrive() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    // Ten minutes to make the contact, then five more for the log to be written.
    assert!(tr.tick(1899).is_empty());
    let out = tr.tick(1900);
    assert_eq!(calls(&out).len(), 1);
    assert!(!calls(&out)[0].ok);
}

#[test]
fn a_contact_logged_after_ten_minutes_does_not_rescue_it() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    tr.on_logged(1601, "K1ABC", BAND, MODE);
    assert!(!calls(&tr.tick(1900))[0].ok);
}

#[test]
fn the_contacts_own_time_decides_not_when_the_log_was_written() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    // The contact ended at 1200. The operator confirmed the log at 1650.
    assert!(tr.tick(1650).is_empty());
    tr.on_logged(1200, "K1ABC", BAND, MODE);
    assert!(calls(&tr.tick(1651))[0].ok);
}

#[test]
fn one_transmission_is_not_an_attempt() {
    let mut tr = tracker();
    tr.on_tx(1000, "K1ABC", BAND, MODE, None);
    assert!(tr.tick(2000).is_empty());
}

#[test]
fn a_call_can_run_past_eight_transmissions() {
    let mut tr = tracker();
    for i in 0..15 {
        tr.on_tx(1000 + i * 30, "K1ABC", BAND, MODE, None);
    }
    assert_eq!(calls(&tr.tick(1900))[0].ntx, 15);
}

#[test]
fn the_same_station_counts_again_only_after_thirty_minutes() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    assert_eq!(tr.tick(1900).len(), 1);
    call_twice(&mut tr, 2000); // 1,000 s after the first attempt began
    assert!(tr.tick(2790).is_empty());
    call_twice(&mut tr, 2800); // 1,800 s after
    assert_eq!(tr.tick(3700).len(), 1);
}

#[test]
fn another_band_is_another_attempt() {
    let mut tr = tracker();
    call_twice(&mut tr, 1000);
    tr.on_tx(1100, "K1ABC", "17m", MODE, None);
    tr.on_tx(1130, "K1ABC", "17m", MODE, None);
    tr.on_logged(1200, "K1ABC", "17m", MODE);
    let out = tr.tick(2100);
    let c = calls(&out);
    assert_eq!(c.len(), 2);
    assert_eq!(c.iter().filter(|c| c.ok).map(|c| c.band.as_str()).collect::<Vec<_>>(), ["17m"]);
}

#[test]
fn a_station_answering_my_cq_is_marked_and_not_counted() {
    let mut tr = tracker();
    tr.on_cq(1000);
    tr.on_decode(1015, "K1ABC", -5, true, BAND);
    call_twice(&mut tr, 1030);
    tr.on_logged(1100, "K1ABC", BAND, MODE);
    let out = tr.tick(1100);
    assert_eq!(calls(&out)[0].init, Init::Cq);
    assert!(!out[0].counts());
}

#[test]
fn a_tail_ender_is_marked_and_counted() {
    let mut tr = tracker();
    tr.on_cq(100); // long ago
    tr.on_decode(1015, "K1ABC", -5, true, BAND);
    call_twice(&mut tr, 1030);
    let out = tr.tick(2000);
    assert_eq!(calls(&out)[0].init, Init::Tail);
    assert!(out[0].counts());
}

#[test]
fn a_station_that_addressed_me_only_after_i_called_was_called_by_me() {
    let mut tr = tracker();
    tr.on_tx(1000, "K1ABC", BAND, MODE, None);
    tr.on_decode(1015, "K1ABC", -5, true, BAND);
    tr.on_tx(1030, "K1ABC", BAND, MODE, None);
    assert_eq!(calls(&tr.tick(2000))[0].init, Init::Me);
}

#[test]
fn a_station_that_addressed_me_long_ago_and_is_called_now_was_called_by_me() {
    let mut tr = tracker();
    tr.on_cq(1000);
    tr.on_decode(1015, "K1ABC", -5, true, BAND);
    tr.on_decode(1700, "K1ABC", -5, false, BAND); // now calling CQ themselves
    call_twice(&mut tr, 1710);
    assert_eq!(calls(&tr.tick(2700))[0].init, Init::Me);
}

// Decision 110: who called first is decided by the latest time the station addressed me in
// the five minutes before my first call, not the first time ever.
#[test]
fn a_station_that_addressed_me_long_ago_and_again_just_now_called_me() {
    let mut tr = tracker();
    tr.on_decode(1000, "K1ABC", -5, true, BAND); // ten minutes before my call
    tr.on_decode(1595, "K1ABC", -5, true, BAND); // and again just now
    call_twice(&mut tr, 1600);
    assert_eq!(calls(&tr.tick(2600))[0].init, Init::Tail);
}

#[test]
fn the_score_at_the_first_transmission_is_the_one_recorded() {
    let mut tr = tracker();
    tr.on_tx(1000, "K1ABC", BAND, MODE, Some(Score { p: 0.25, shown: false }));
    tr.on_tx(1030, "K1ABC", BAND, MODE, Some(Score { p: 0.9, shown: false }));
    let out = tr.tick(2000);
    assert_eq!((calls(&out)[0].p, calls(&out)[0].shown), (Some(0.25), Some(false)));
}

#[test]
fn an_old_decode_is_not_offered_as_the_signal_strength() {
    let mut tr = tracker();
    tr.on_decode(100, "K1ABC", -3, false, BAND);
    call_twice(&mut tr, 1000);
    assert_eq!(calls(&tr.tick(2000))[0].snr, None);
}

#[test]
fn portable_and_prefixed_calls_are_the_same_station() {
    assert_eq!(base_call("k1abc/p"), "K1ABC");
    assert_eq!(base_call("VP9/K1ABC"), "K1ABC");
    assert_eq!(base_call("K1ABC/QRP"), "K1ABC");
    assert_eq!(base_call("<K1ABC>"), "K1ABC");
    let mut tr = tracker();
    tr.on_tx(1000, "K1ABC/P", BAND, MODE, None);
    tr.on_tx(1030, "K1ABC", BAND, MODE, None);
    tr.on_logged(1100, "k1abc/p", BAND, MODE);
    let out = tr.tick(1100);
    assert_eq!((calls(&out).len(), calls(&out)[0].ntx, calls(&out)[0].ok), (1, 2, true));
}

#[test]
fn a_band_change_to_an_undecoded_station_is_followed_for_fifteen_minutes() {
    let mut tr = tracker();
    tr.on_band_click(1000, "JA1ZZZ", "17m", MODE, "needed", "nearRx", Some(Score { p: 0.4, shown: true }));
    tr.on_decode(1095, "JA1ZZZ", -15, false, "17m");
    assert!(tr.tick(1899).is_empty());
    let out = tr.tick(1900);
    let Record::Qsy(q) = &out[0] else { panic!("expected a band-change record") };
    assert_eq!((q.decoded, q.ok, q.surface.as_str(), q.rule.as_str(), q.p), (true, false, "needed", "nearRx", Some(0.4)));
    assert!(out[0].counts());
}

#[test]
fn a_band_change_decode_after_five_minutes_is_too_late_but_a_contact_still_counts() {
    let mut tr = tracker();
    tr.on_band_click(1000, "JA1ZZZ", "17m", MODE, "spots", "continent", None);
    tr.on_decode(1301, "JA1ZZZ", -15, false, "17m");
    tr.on_logged(1500, "JA1ZZZ", "17m", MODE);
    let out = tr.tick(1500);
    let Record::Qsy(q) = &out[0] else { panic!() };
    assert_eq!((q.decoded, q.ok), (false, true));
}

#[test]
fn a_click_on_a_station_just_decoded_is_not_a_band_change_event() {
    let mut tr = tracker();
    tr.on_decode(950, "JA1ZZZ", -15, false, "17m");
    tr.on_band_click(1000, "JA1ZZZ", "17m", MODE, "needed", "nearRx", None);
    assert!(tr.tick(3000).is_empty());
}

#[test]
fn the_record_on_the_wire_has_the_agreed_names() {
    let mut tr = tracker();
    tr.on_decode(990, "K1ABC", -12, false, BAND);
    tr.on_tx(1000, "K1ABC", BAND, MODE, Some(Score { p: 0.5, shown: true }));
    tr.on_tx(1030, "K1ABC", BAND, MODE, None);
    tr.on_logged(1090, "K1ABC", BAND, MODE);
    let json = serde_json::to_value(&tr.tick(1100)[0]).unwrap();
    assert_eq!(json, serde_json::json!({
        "v": 1, "kind": "call", "call": "W9XYZ", "app": "test/0", "t": 1000,
        "band": "20m", "mode": "FT8", "me": "EN52", "dx": "K1ABC", "snr": -12, "snrAge": 10,
        "ntx": 2, "init": "me", "p": 0.5, "shown": true, "ok": true, "logged": true
    }));
}

#[test]
fn a_finer_locator_given_to_the_tracker_is_cut_to_four_characters() {
    let mut tr = Tracker::new("W9XYZ", "EN52wa", "test/0");
    call_twice(&mut tr, 1000);
    assert_eq!(calls(&tr.tick(2000))[0].me, "EN52");
}

// The server's rule (decision 121, rule A): the longest part shaped as an amateur callsign,
// the later on a tie; with no such part, the longest, the first on a tie. These are the cases
// of the server's test/gate0.test.ts, "the base callsign": keep the two lists the same.
#[test]
fn the_base_is_the_servers() {
    let cases = [
        ("VE3/K1A", "K1A"),
        ("KH6/K4X", "K4X"),
        ("K1A/QRPP", "K1A"),
        ("VK9X/W1AW", "W1AW"),
        ("K1ABC/P", "K1ABC"),
        ("PJ4/K1ABC", "K1ABC"),
        ("K1ABC/VE3", "K1ABC"),
        ("DL/G4ABC/P", "G4ABC"),
        ("K1ABC", "K1ABC"),
        ("VE3/14QQ999", "14QQ999"),
        ("14QQ999/P", "14QQ999"),
        ("VE3/KH6", "VE3"),
        // Each pins one part of the shape (the review of 0.2.1): a digit only fourth, a digit
        // only fifth, a digit only first, six digits, five digits, two digits first.
        ("QQQ0QQ/Q1DX", "QQQ0QQ"),
        ("Q1A/QQQQ1Q", "Q1A"),
        ("Q1A/1QQQQ", "Q1A"),
        ("Q1A/Q123456Q", "Q1A"),
        ("Q1A/Q12345Q", "Q12345Q"),
        ("Q1A/12QQQ", "Q1A"),
    ];
    for (sent, want) in cases {
        assert_eq!(base_call(sent), want, "{sent}");
    }
}

// What no rule by shape can solve, as the server leaves it: a longer prefix ending in a
// letter wins, and a same-length prefix written after the call is taken as the station.
#[test]
fn the_servers_residual_cases_come_out_as_the_servers() {
    assert_eq!(base_call("VP2E/K4X"), "VP2E");
    assert_eq!(base_call("W1AW/VK9X"), "VK9X");
    assert_eq!(base_call("<ve3/k1a>"), "K1A");
}

// Decision 121: the operator's own callsign as the server checks it on every route that takes
// one (src/intake.ts ownCall): today's rule (3 to 11 of A-Z, 0-9 and /, a letter and a digit),
// and some part between slashes shaped as an amateur callsign. Real shapes from the callsign
// review, with the ties the server takes since the later-on-a-tie change; each list was run
// through the server's own isCall, base and AMATEUR on 2026-12-07 and agrees.
#[test]
fn the_own_call_is_checked_as_the_server_checks_it() {
    let taken = [
        "K4X", "W1AW", "K1A", "JY1A", "Q9QQQ", "M0ABC", "2E0ABC", "4X1AB", "3DA0AB", "1A0QQ", "4U1QQQ", "VP2E", "E71A", "T77C",
        "A65BX", "YW18FIFA", "GB100ABC", "OL2018X", "I20000X", "K1ABC/P", "K1ABC/MM", "K1ABC/3", "VE3/K1ABC", "F/G4ABC",
        "DL/G4ABC/P", "VE3/2E0ABC", "K4X/QRP", "VP2E/K4X", "VK9X/W1AW", "VE3/K1A", "KH6/K4X", "K1A/QRPP", "Q0TEST",
        "Q0TEST/P", "K1ABC/",
    ];
    for call in taken {
        assert!(is_amateur_call(call), "{call}");
    }
    let refused = [
        "14PAT737", "JY1", "2E0", "3DA0", "G4", "k1abc", " K1ABC", "K1ABC ", "CT3/DL1ABC/P", "Q0TEST1", "",
        "Q1A123456", "12ABC", "<K1ABC>",
    ];
    for call in refused {
        assert!(!is_amateur_call(call), "{call}");
    }
}
