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

#[test]
fn the_request_carries_my_call_coarse_locator_band_mode_and_the_decoded_calls() {
    let body = request_body(&on(), station(), vec!["DL1XYZ".into(), "K1ABC".into()]).unwrap();
    assert_eq!(body, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":["DL1XYZ","K1ABC"],"keep":false}"#);
}

#[test]
fn the_server_is_asked_to_keep_its_copy_only_while_outcomes_are_being_sent() {
    let keep = |settings: &Settings| serde_json::from_str::<serde_json::Value>(&request_body(settings, station(), vec!["K1ABC".into()]).unwrap()).unwrap()["keep"].clone();
    assert_eq!(keep(&on()), false);
    assert_eq!(keep(&Settings { send_outcomes: true, ..on() }), true);
}

#[test]
fn the_finer_locator_never_goes_into_a_score_request() {
    let settings = Settings { grid_fine: Some("EN52wa".into()), ..on() };
    let body = request_body(&settings, Some(("W9XYZ".into(), "EN52WA".into(), "20m", "FT8".into())), vec!["K1ABC".into()]).unwrap();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["grid"], "EN52");
}

#[test]
fn no_request_is_built_while_scores_and_outcomes_are_both_off() {
    let off = Settings { show_scores: false, send_outcomes: false, ..Default::default() };
    assert_eq!(request_body(&off, station(), vec!["K1ABC".into()]), None);
}

#[test]
fn a_request_is_built_while_outcomes_are_sent_even_with_scores_off() {
    let settings = Settings { show_scores: false, send_outcomes: true, ..Default::default() };
    let body = request_body(&settings, station(), vec!["K1ABC".into()]).unwrap();
    assert_eq!(body, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":["K1ABC"],"keep":true}"#);
}

#[test]
fn no_request_is_built_before_wsjtx_has_said_who_and_where_i_am_or_with_nothing_decoded() {
    assert_eq!(request_body(&on(), None, vec!["K1ABC".into()]), None);
    assert_eq!(request_body(&on(), Some(("W9XYZ".into(), "".into(), "20m", "FT8".into())), vec!["K1ABC".into()]), None);
    assert_eq!(request_body(&on(), Some(("".into(), "EN52".into(), "20m", "FT8".into())), vec!["K1ABC".into()]), None);
    assert_eq!(request_body(&on(), station(), vec![]), None);
}

#[test]
fn at_most_a_hundred_targets_are_sent() {
    let targets: Vec<String> = (0..250).map(|i| format!("K1A{i:03}")).collect();
    let body = request_body(&on(), station(), targets).unwrap();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["targets"].as_array().unwrap().len(), MAX_TARGETS);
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
    let targets = ["K1ABC", "A1", "<...>", "k1abd", "TOOLONGCALL1", "NODIGIT", "12345", "W9XYZ/P", "DL 1XY"].map(String::from).to_vec();
    let body = request_body(&on(), station(), targets).unwrap();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["targets"], serde_json::json!(["K1ABC", "W9XYZ/P"]));
    assert_eq!(request_body(&on(), station(), vec!["<...>".into()]), None);
}
