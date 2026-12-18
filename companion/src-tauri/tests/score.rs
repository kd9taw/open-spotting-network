mod support;
use osn_companion::score::{apply_reply, request_body, Backoff, MAX_TARGETS};
use osn_companion::settings::Settings;
use osn_outcome::Record;
use osn_wsjtx::Session;
use support::wsjtx::*;
use support::T0;

fn on() -> Settings {
    Settings { show_scores: true, send_outcomes: false, ..Default::default() }
}

fn station() -> Option<(String, String, &'static str, String)> {
    Some(("W9XYZ".to_string(), "EN52".to_string(), "20m", "FT8".to_string()))
}

/// Targets with no decode behind them.
fn bare(calls: &[&str]) -> Vec<(String, Option<i32>)> {
    calls.iter().map(|c| (c.to_string(), None)).collect()
}

#[test]
fn a_decoded_station_goes_with_its_db_and_any_other_as_a_plain_callsign() {
    let targets = vec![("K1ABC".to_string(), None), ("DL1XYZ".to_string(), Some(-12)), ("JA1XYZ".to_string(), Some(3))];
    let body = request_body(&on(), station(), targets).unwrap();
    assert_eq!(body, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":["K1ABC",{"call":"DL1XYZ","snr":-12},{"call":"JA1XYZ","snr":3}],"keep":false}"#);
}

#[test]
fn a_db_the_server_would_refuse_is_left_off_and_the_callsign_sent_plain() {
    let targets = [-41, -40, 60, 61].iter().enumerate().map(|(i, &snr)| (format!("K{i}ABC"), Some(snr))).collect();
    let body = request_body(&on(), station(), targets).unwrap();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["targets"], serde_json::json!(["K0ABC", {"call": "K1ABC", "snr": -40}, {"call": "K2ABC", "snr": 60}, "K3ABC"]));
}

#[test]
fn the_request_carries_my_call_coarse_locator_band_mode_and_the_decoded_calls() {
    let body = request_body(&on(), station(), bare(&["DL1XYZ", "K1ABC"])).unwrap();
    assert_eq!(body, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":["DL1XYZ","K1ABC"],"keep":false}"#);
}

#[test]
fn the_server_is_asked_to_keep_its_copy_only_while_outcomes_are_being_sent() {
    let keep = |settings: &Settings| serde_json::from_str::<serde_json::Value>(&request_body(settings, station(), bare(&["K1ABC"])).unwrap()).unwrap()["keep"].clone();
    assert_eq!(keep(&on()), false);
    assert_eq!(keep(&Settings { send_outcomes: true, ..on() }), true);
}

#[test]
fn the_finer_locator_never_goes_into_a_score_request() {
    let settings = Settings { grid_fine: Some("EN52wa".into()), ..on() };
    let body = request_body(&settings, Some(("W9XYZ".into(), "EN52WA".into(), "20m", "FT8".into())), bare(&["K1ABC"])).unwrap();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["grid"], "EN52");
}

#[test]
fn no_request_is_built_while_scores_and_outcomes_are_both_off() {
    let off = Settings { show_scores: false, send_outcomes: false, ..Default::default() };
    assert_eq!(request_body(&off, station(), bare(&["K1ABC"])), None);
}

#[test]
fn a_request_is_built_while_outcomes_are_sent_even_with_scores_off() {
    let settings = Settings { show_scores: false, send_outcomes: true, ..Default::default() };
    let body = request_body(&settings, station(), bare(&["K1ABC"])).unwrap();
    assert_eq!(body, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":["K1ABC"],"keep":true}"#);
}

#[test]
fn no_request_is_built_before_wsjtx_has_said_who_and_where_i_am_or_with_nothing_decoded() {
    assert_eq!(request_body(&on(), None, bare(&["K1ABC"])), None);
    assert_eq!(request_body(&on(), Some(("W9XYZ".into(), "".into(), "20m", "FT8".into())), bare(&["K1ABC"])), None);
    assert_eq!(request_body(&on(), Some(("".into(), "EN52".into(), "20m", "FT8".into())), bare(&["K1ABC"])), None);
    assert_eq!(request_body(&on(), station(), bare(&[])), None);
}

// Decision 219: the server takes up to 250 targets in one request.
#[test]
fn two_hundred_fifty_targets_are_sent_whole_and_a_251st_is_cut() {
    assert_eq!(MAX_TARGETS, 250);
    for (heard, sent) in [(250, 250), (251, 250)] {
        let targets = (0..heard).map(|i| (format!("K1A{i:03}"), Some(-10))).collect();
        let body = request_body(&on(), station(), targets).unwrap();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["targets"].as_array().unwrap().len(), sent, "{heard} heard");
    }
}

#[test]
fn a_station_the_server_says_to_hide_is_withheld_from_the_ui_but_its_score_is_still_recorded_as_not_shown() {
    let (shown, hid) = ("K1AAA".to_string(), "K1AAB".to_string());
    let mut s = Session::new("companion/0.1.0");
    s.feed(T0, &status(StatusFields::default()));
    let reply = r#"{"v":1,"asOf":1796400000,"ttl":120,"scores":[{"call":"K1AAA","p":0.62,"show":true},{"call":"K1AAB","p":0.25,"show":false},{"call":"JA1XYZ","p":null,"show":true}],"attribution":"Spots from PSKReporter"}"#;
    let applied = apply_reply(reply, &mut s, true).unwrap();
    assert_eq!(applied.visible, vec![(shown.clone(), 0.62)]);
    assert_eq!(applied.attribution, "Spots from PSKReporter");

    // Call each of them, and see what the outcome record says the operator could see.
    for (i, call) in [&shown, &hid].into_iter().enumerate() {
        let t = T0 + 100 * i as u64;
        let text = format!("{call} W9XYZ EN52");
        for (dt, on) in [(0, true), (13, false), (30, true), (43, false)] {
            s.feed(t + dt, &status(StatusFields { tx_enabled: true, transmitting: on, tx_message: Some(&text), ..Default::default() }));
        }
    }
    let out = s.tick(T0 + 2000);
    let seen: Vec<(String, Option<f32>, Option<bool>)> = out
        .iter()
        .map(|r| match r {
            Record::Call(c) => (c.dx.clone(), c.p, c.shown),
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(seen, vec![(shown, Some(0.62), Some(true)), (hid, Some(0.25), Some(false))]);
}

#[test]
fn a_score_the_server_did_not_say_to_show_is_not_shown() {
    let mut s = Session::new("companion/0.1.0");
    let reply = r#"{"scores":[{"call":"K1ABC","p":0.5}],"attribution":""}"#;
    assert_eq!(apply_reply(reply, &mut s, true).unwrap().visible, vec![]);
    assert!(apply_reply("<html>gateway error</html>", &mut s, true).is_err());
}

#[test]
fn scores_outside_zero_to_one_are_not_scores() {
    let mut s = Session::new("companion/0.1.0");
    let reply = r#"{"scores":[{"call":"K1ABC","p":1.7,"show":true},{"call":"K1ABD","p":-1,"show":true}],"attribution":""}"#;
    assert_eq!(apply_reply(reply, &mut s, true).unwrap().visible, vec![]);
}

#[test]
fn each_failure_doubles_the_wait_up_to_ten_minutes_and_a_success_resets_it() {
    let mut b = Backoff::default();
    assert_eq!(b.delay(), 60);
    let mut waits = Vec::new();
    for _ in 0..6 {
        b.failed();
        waits.push(b.delay());
    }
    assert_eq!(waits, [120, 240, 480, 600, 600, 600]);
    b.ok();
    assert_eq!(b.delay(), 60);
}

#[test]
fn targets_the_server_would_not_take_as_callsigns_are_left_out() {
    let targets = ["K1ABC", "A1", "<...>", "k1abd", "TOOLONGCALL1", "NODIGIT", "12345", "W9XYZ/P", "DL 1XY"].map(|c| (c.to_string(), None)).to_vec();
    let body = request_body(&on(), station(), targets).unwrap();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["targets"], serde_json::json!(["K1ABC", "W9XYZ/P"]));
    assert_eq!(request_body(&on(), station(), bare(&["<...>"])), None);
}
