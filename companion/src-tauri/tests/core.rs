mod support;
use std::sync::Mutex;

use osn_companion::core::{network_pass, save_station, Core, UpdateView, SCORE_EVERY_S, UPDATE_EVERY_S, UPLOAD_EVERY_S};
use osn_companion::http::{Reply, Ureq};
use osn_companion::listener::BindError;
use osn_companion::settings::Settings;
use osn_companion::wsjtx_ini::Sender;
use support::wsjtx::*;
use support::{decode_at, tx, Dir, Fake, T0};

struct Fixture {
    _dir: Dir,
    core: Mutex<Core>,
}

fn fixture(change: impl FnOnce(&mut Settings)) -> Fixture {
    let dir = Dir::new("core");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let mut settings = core.settings().clone();
    settings.server = "https://osn.example/".into();
    // Each test turns on what it is about.
    settings.send_outcomes = false;
    settings.show_scores = false;
    // The first-run screen answered, as on every install after its first opening.
    settings.first_run_seen = true;
    change(&mut settings);
    core.save_settings(settings).unwrap();
    assert!(!dir.path().join("data").join("install-secret").exists(), "no secret is made or kept");
    Fixture { _dir: dir, core: Mutex::new(core) }
}

/// WSJT-X says who I am and decodes two stations.
fn hear(f: &Fixture, now: u64, calls: &[&str]) {
    let mut core = f.core.lock().unwrap();
    core.datagram(now, &status(StatusFields::default()));
    for call in calls {
        core.datagram(now, &decode_at(now, -12, &format!("CQ {call} FN42")));
    }
}

/// A whole contact with K1ABC, logged.
fn contact(f: &Fixture, t: u64) {
    let mut core = f.core.lock().unwrap();
    core.datagram(t, &status(StatusFields::default()));
    for (dt, on) in [(15, true), (28, false), (45, true), (58, false)] {
        core.datagram(t + dt, &tx("K1ABC W9XYZ EN52", on));
    }
    core.datagram(t + 80, &qso_logged(t + 75, "K1ABC", 14_074_000, "FT8", "", t + 15));
    core.tick(t + 81);
}

/// Each score with whether the server says to show it, good for 120 seconds as the server says.
fn score_reply(scores: &[(&str, f32, bool)]) -> String {
    let scores: Vec<String> = scores.iter().map(|(c, p, show)| format!(r#"{{"call":"{c}","p":{p},"show":{show}}}"#)).collect();
    format!(r#"{{"v":1,"ttl":120,"scores":[{}],"attribution":"Spots from PSKReporter"}}"#, scores.join(","))
}

#[test]
fn a_first_run_sends_nothing_to_anyone() {
    let f = fixture(|_| {});
    hear(&f, T0, &["K1ABC", "DL1XYZ"]);
    contact(&f, T0);
    let fake = Fake::default();
    for dt in [0, 61, 301, 3600] {
        network_pass(&f.core, &fake, T0 + 100 + dt);
    }
    assert!(fake.requests().is_empty());
    let view = f.core.lock().unwrap().view(T0 + 100);
    assert_eq!(view.outbox, "");
    let settings = f.core.lock().unwrap().settings().clone();
    let (_, saved) = save_station(&f.core, &fake, settings, T0).unwrap();
    assert!(!saved.good);
    assert!(fake.requests().is_empty());
}

#[test]
fn scores_are_asked_for_once_a_minute_at_most() {
    let f = fixture(|s| s.show_scores = true);
    hear(&f, T0, &["K1ABC", "DL1XYZ"]);
    let fake = Fake::default().body(200, &score_reply(&[])).body(200, &score_reply(&[]));
    for dt in [0, 1, 30, SCORE_EVERY_S - 1, SCORE_EVERY_S, SCORE_EVERY_S + 5] {
        network_pass(&f.core, &fake, T0 + dt);
    }
    let sent = fake.requests();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].0, "https://osn.example/v0/score");
    assert_eq!(sent[0].1, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":[{"call":"DL1XYZ","snr":-12},{"call":"K1ABC","snr":-12}],"keep":false}"#);
}

#[test]
fn failed_score_requests_are_spaced_further_and_further_apart() {
    let f = fixture(|s| s.show_scores = true);
    let fake = Fake::default().unreachable().status(503).body(200, "not json").body(200, &score_reply(&[])).body(200, &score_reply(&[]));
    let mut asked_at = Vec::new();
    for dt in 0..950 {
        hear(&f, T0 + dt, &["K1ABC"]);
        let before = fake.requests().len();
        network_pass(&f.core, &fake, T0 + dt);
        if fake.requests().len() > before {
            asked_at.push(dt);
        }
    }
    assert_eq!(asked_at, [0, 120, 360, 840, 900]);
}

#[test]
fn the_ui_gets_scores_only_for_stations_the_server_says_to_show() {
    let f = fixture(|s| s.show_scores = true);
    let (shown, hid) = ("K1AAA".to_string(), "K1AAB".to_string());
    hear(&f, T0, &[&shown, &hid, "JA1XYZ"]);
    let fake = Fake::default().body(200, &score_reply(&[(&shown, 0.62, true), (&hid, 0.25, false)]));
    network_pass(&f.core, &fake, T0 + 1);

    let view = f.core.lock().unwrap().view(T0 + 2);
    let p = |call: &str| view.rows.iter().find(|r| r.call == call).unwrap().p;
    assert_eq!(view.rows.len(), 3);
    assert_eq!(p(&shown), Some(0.62));
    assert_eq!(p(&hid), None, "a hidden station looks the same as one with no score yet");
    assert_eq!(p("JA1XYZ"), None);
    assert_eq!(view.attribution, "Spots from PSKReporter");
    let json = serde_json::to_string(&view).unwrap();
    assert!(!json.contains("0.25"));
}

#[test]
fn switching_scores_off_stops_the_requests_and_clears_the_scores() {
    let f = fixture(|s| s.show_scores = true);
    let shown = "K1AAA".to_string();
    hear(&f, T0, &[&shown]);
    let fake = Fake::default().body(200, &score_reply(&[(&shown, 0.62, true)]));
    network_pass(&f.core, &fake, T0 + 1);
    {
        let mut core = f.core.lock().unwrap();
        let mut s = core.settings().clone();
        s.show_scores = false;
        core.save_settings(s).unwrap();
        let view = core.view(T0 + 2);
        assert!(view.rows.iter().all(|r| r.p.is_none()));
        assert_eq!(view.attribution, "");
    }
    network_pass(&f.core, &fake, T0 + 1000);
    assert_eq!(fake.requests().len(), 1);
}

#[test]
fn an_outcome_is_shown_as_it_will_be_sent_and_goes_at_most_every_five_minutes() {
    let f = fixture(|s| s.send_outcomes = true);
    // A scored call, so that it counts towards the 100.
    let reply = Reply { status: 200, body: score_reply(&[("K1ABC", 0.5, false)]), retry_after: None };
    f.core.lock().unwrap().score_done(T0, Ok(reply));
    contact(&f, T0);
    let shown = f.core.lock().unwrap().view(T0 + 82).outbox;
    assert!(shown.starts_with(r#"{"kind":"call","v":1,"call":"W9XYZ","#), "{shown}");
    assert!(shown.ends_with("\"ok\":true,\"logged\":true}\n"));
    assert_eq!(shown.lines().count(), 1);

    let fake = Fake::default().unreachable().status(200);
    network_pass(&f.core, &fake, T0 + 100);
    assert_eq!(f.core.lock().unwrap().view(T0 + 101).outbox, shown, "kept after a failure");
    network_pass(&f.core, &fake, T0 + 100 + UPLOAD_EVERY_S - 1);
    assert_eq!(fake.requests().len(), 1);
    network_pass(&f.core, &fake, T0 + 100 + UPLOAD_EVERY_S);
    let sent = fake.requests();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1].0, "https://osn.example/v0/outcome");
    // The score was not shown, so the screen masks it; the record goes as it is.
    assert_eq!(sent[1].1, format!("{{\"records\":[{}]}}", shown.trim_end().replace("•••", "0.5")));
    let view = f.core.lock().unwrap().view(T0 + 500);
    assert_eq!(view.outbox, "");
}

#[test]
fn switching_sending_off_leaves_unsent_records_unsent_until_deleted() {
    let f = fixture(|s| s.send_outcomes = true);
    f.core.lock().unwrap().score_done(T0, support::empty_score_reply());
    contact(&f, T0);
    let fake = Fake::default();
    let mut core = f.core.lock().unwrap();
    let mut s = core.settings().clone();
    s.send_outcomes = false;
    core.save_settings(s).unwrap();
    drop(core);
    network_pass(&f.core, &fake, T0 + 1000);
    assert!(fake.requests().is_empty());
    let mut core = f.core.lock().unwrap();
    assert_eq!(core.view(T0 + 1001).outbox.lines().count(), 1);
    core.delete_unsent().unwrap();
    assert_eq!(core.view(T0 + 1002).outbox, "");
}

/// Presses "Save" on "Station details" with `change` made to the settings held.
fn save_with(f: &Fixture, fake: &Fake, change: impl FnOnce(&mut Settings)) -> Result<osn_companion::core::StationSaved, String> {
    save_at(f, fake, T0, change)
}

/// Presses "Save" on "Station details" at `now`.
fn save_at(f: &Fixture, fake: &Fake, now: u64, change: impl FnOnce(&mut Settings)) -> Result<osn_companion::core::StationSaved, String> {
    let mut s = f.core.lock().unwrap().settings().clone();
    change(&mut s);
    save_station(&f.core, fake, s, now).map(|(_, saved)| saved)
}

/// The settings as kept in the file, as the program would read them when next opened.
fn on_disk(f: &Fixture) -> Settings {
    Settings::load(&f._dir.path().join("config").join("settings.json"))
}

#[test]
fn station_details_go_only_when_sending_is_on_and_say_what_the_operator_declared() {
    let f = fixture(|s| s.send_outcomes = true);
    let declare = |s: &mut Settings| {
        s.power_w = Some(25.0);
        s.antenna_kind = "endfed".into();
        s.antenna_note = "sloping".into();
        s.antenna_height_m = Some(8.0);
        s.antenna_direction = "fixed".into();
    };
    let fake = Fake::default().status(200).status(200).status(200).status(200).body(400, r#"{"why":"grid: must be a locator of 4 or 6 characters"}"#);
    let saved = save_with(&f, &fake, declare).unwrap();
    assert_eq!(saved.note, "Saved on this computer but not sent. WSJT-X has not reported your callsign and locator yet. Start WSJT-X on FT8 or FT4 and try again.");
    assert!(fake.requests().is_empty());
    assert_eq!(on_disk(&f).power_w, Some(25.0), "kept here all the same");

    hear(&f, T0, &[]);
    let saved = save_with(&f, &fake, |_| {}).unwrap();
    assert_eq!((saved.note.as_str(), saved.good), ("Saved on this computer and sent to the server.", true));
    let sent = fake.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "https://osn.example/v0/station");
    assert_eq!(sent[0].1, r#"{"v":1,"call":"W9XYZ","powerW":25.0,"antenna":{"kind":"endfed","note":"sloping","heightM":8.0,"direction":"fixed","gainDbi":null,"mount":null,"radials":null},"grid":"EN52"}"#);

    save_with(&f, &fake, |s| {
        s.power_w = None;
        s.antenna_kind = String::new();
        s.grid_fine = Some("EN52wa".into());
    })
    .unwrap();
    assert_eq!(fake.requests()[1].1, r#"{"v":1,"call":"W9XYZ","powerW":null,"antenna":null,"grid":"EN52wa"}"#);
    // Typed in either case, sent in the usual form.
    save_with(&f, &fake, |s| s.grid_fine = Some("EN52".into())).unwrap();
    let saved = save_with(&f, &fake, |s| s.grid_fine = Some("en52WA".into())).unwrap();
    assert_eq!(f.core.lock().unwrap().settings().grid_fine.as_deref(), Some("EN52wa"));
    assert!(saved.good);
    assert!(fake.requests()[3].1.ends_with(r#""grid":"EN52wa"}"#));
    let saved = save_with(&f, &fake, |s| s.power_w = Some(5.0)).unwrap();
    assert_eq!(saved.note, "Saved on this computer but not sent. The server answered 400 (grid: must be a locator of 4 or 6 characters). Nothing was saved there.");
    assert!(!saved.good);
}

#[test]
fn save_with_sending_on_stores_the_details_and_sends_them_once() {
    let f = fixture(|s| s.send_outcomes = true);
    hear(&f, T0, &[]);
    let fake = Fake::default().status(200);
    let saved = save_with(&f, &fake, |s| s.power_w = Some(100.0)).unwrap();
    assert_eq!((saved.note.as_str(), saved.good), ("Saved on this computer and sent to the server.", true));
    let sent = fake.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0], ("https://osn.example/v0/station".to_string(), r#"{"v":1,"call":"W9XYZ","powerW":100.0,"antenna":null,"grid":"EN52"}"#.to_string()));
    assert_eq!(on_disk(&f).power_w, Some(100.0));
    // Nothing changed since the last send: not sent again, and the operator is told why.
    let saved = save_with(&f, &fake, |_| {}).unwrap();
    assert_eq!((saved.note.as_str(), saved.good), ("Saved on this computer but not sent. Nothing has changed since they were last sent.", true));
    assert_eq!(fake.requests().len(), 1);
}

#[test]
fn save_with_sending_off_only_stores_the_details_and_says_so() {
    let f = fixture(|_| {});
    hear(&f, T0, &[]);
    let fake = Fake::default();
    let saved = save_with(&f, &fake, |s| s.power_w = Some(100.0)).unwrap();
    assert_eq!(saved.note, "Saved on this computer but not sent. Station details are sent only while \"Take part in OSN\" and \"Send contact outcomes\" are on.");
    assert!(fake.requests().is_empty());
    assert_eq!(on_disk(&f).power_w, Some(100.0));
}

#[test]
fn save_with_the_main_switch_off_only_stores_the_details_and_says_why() {
    let f = fixture(|s| {
        s.send_outcomes = true;
        s.take_part = Some(false);
    });
    hear(&f, T0, &[]);
    let fake = Fake::default();
    let saved = save_with(&f, &fake, |s| s.power_w = Some(100.0)).unwrap();
    assert_eq!(saved.note, "Saved on this computer but not sent. Station details are sent only while \"Take part in OSN\" and \"Send contact outcomes\" are on.");
    assert!(fake.requests().is_empty());
    assert_eq!(on_disk(&f).power_w, Some(100.0));
}

#[test]
fn a_failed_upload_leaves_the_details_saved_here_and_is_not_retried_by_itself() {
    let f = fixture(|s| s.send_outcomes = true);
    hear(&f, T0, &[]);
    let fake = Fake::default().unreachable().body(429, r#"{"why":"too many station descriptions from this address; try again in an hour"}"#).status(200);
    let saved = save_with(&f, &fake, |s| s.power_w = Some(100.0)).unwrap();
    assert_eq!((saved.note.as_str(), saved.good), ("Saved on this computer but not sent. The server could not be reached (no route).", false));
    assert_eq!(on_disk(&f).power_w, Some(100.0));
    for dt in [1, 61, 301, 3600] {
        network_pass(&f.core, &fake, T0 + dt);
    }
    assert_eq!(fake.requests().len(), 1, "no retry on its own");
    let saved = save_with(&f, &fake, |_| {}).unwrap();
    assert_eq!(saved.note, "Saved on this computer but not sent. The server answered 429 (too many station descriptions from this address; try again in an hour). Nothing was saved there.");
    // A failed send is not a send: the same details go on the next Save.
    save_with(&f, &fake, |_| {}).unwrap();
    assert_eq!(fake.requests().len(), 3);
}

/// With the real client: a redirect is a refusal like any other, for scores, records and station
/// details. Nothing is taken for sent, and it is tried again no sooner.
#[test]
fn a_redirect_is_a_refusal_tried_again_later() {
    for status in [302, 307, 308] {
        let (server, had) = support::redirecting(status, true);
        let f = fixture(|s| (s.send_outcomes, s.show_scores, s.server) = (true, true, server));
        let (http, posts) = (Ureq::default(), |path: &str| had.lock().unwrap().iter().filter(|l| l.contains(path)).count());
        f.core.lock().unwrap().score_done(T0, support::empty_score_reply());
        contact(&f, T0);
        let waiting = || f.core.lock().unwrap().view(T0 + 100).outbox;
        let before = waiting();
        assert_eq!(before.lines().count(), 1);
        for dt in 0..UPLOAD_EVERY_S {
            if dt % 60 == 0 {
                hear(&f, T0 + 100 + dt, &["K1ABC"]);
            }
            network_pass(&f.core, &http, T0 + 100 + dt);
        }
        // The scores at 0 and 120 seconds, the next at 360.
        assert_eq!((posts("/v0/outcome"), posts("/v0/score")), (1, 2), "{status}");
        network_pass(&f.core, &http, T0 + 100 + UPLOAD_EVERY_S);
        assert_eq!(posts("/v0/outcome"), 2, "{status}: tried again");
        assert_eq!(waiting(), before);
        let view = f.core.lock().unwrap().view(T0 + 401);
        assert_eq!(view.last_sent, None);
        assert!(view.score_note.contains(&format!("he server answered {status}")), "{}", view.score_note);
        // Not taken for sent: the same details go on the next "Save".
        for n in 1..3 {
            let settings = f.core.lock().unwrap().settings().clone();
            let (_, saved) = save_station(&f.core, &http, settings, T0 + 401).unwrap();
            assert_eq!(saved.note, format!("Saved on this computer but not sent. The server answered {status}. Nothing was saved there."));
            assert!(!saved.good);
            assert_eq!(posts("/v0/station"), n);
        }
        assert_eq!(posts("/elsewhere"), 0, "{status} was followed");
    }
}

#[test]
fn details_that_fail_the_checks_are_neither_saved_nor_sent() {
    let f = fixture(|s| s.send_outcomes = true);
    hear(&f, T0, &[]);
    let fake = Fake::default();
    assert!(save_with(&f, &fake, |s| s.power_w = Some(-1.0)).is_err());
    assert!(fake.requests().is_empty());
    assert_eq!(on_disk(&f).power_w, None);
}

/// A new install, before the first-run screen is answered, with the switches as given.
fn unanswered(dir: &Dir, send_outcomes: bool, show_scores: bool) -> Mutex<Core> {
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let s = Settings { server: "https://osn.example".into(), send_outcomes, show_scores, ..core.settings().clone() };
    core.save_settings(s).unwrap();
    assert!(!core.settings().first_run_seen);
    Mutex::new(core)
}

/// Owner's decision 2026-12-06: hold until answered. WSJT-X is heard, a contact is made,
/// station details are saved, and an hour passes: nothing leaves the computer.
fn nothing_leaves(core: &Mutex<Core>) {
    let fake = Fake::default();
    {
        let mut c = core.lock().unwrap();
        c.datagram(T0, &status(StatusFields::default()));
        c.datagram(T0, &decode_at(T0, -12, "CQ K1ABC FN42"));
    }
    for dt in [0, 61, 301, 3600] {
        network_pass(core, &fake, T0 + dt);
    }
    let settings = core.lock().unwrap().settings().clone();
    let (_, saved) = save_station(core, &fake, settings, T0).unwrap();
    assert!(!saved.good, "{}", saved.note);
    for dt in [3700, 4000] {
        network_pass(core, &fake, T0 + dt);
    }
    assert!(fake.requests().is_empty(), "{:?}", fake.requests());
}

#[test]
fn before_the_first_run_screen_is_answered_nothing_is_sent_in_any_switch_state() {
    for (send, show) in [(true, true), (true, false), (false, true), (false, false)] {
        let dir = Dir::new("core");
        nothing_leaves(&unanswered(&dir, send, show));
    }
}

#[test]
fn a_restart_before_answering_still_sends_nothing() {
    let dir = Dir::new("core");
    drop(unanswered(&dir, true, true));
    let again = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    assert!(!again.settings().first_run_seen);
    nothing_leaves(&Mutex::new(again));
}

#[test]
fn carry_on_starts_sending() {
    let dir = Dir::new("core");
    let core = unanswered(&dir, true, true);
    core.lock().unwrap().answer_first_run(false).unwrap();
    hear_on(&core, T0);
    let fake = Fake::default().body(200, &score_reply(&[]));
    network_pass(&core, &fake, T0);
    assert_eq!(fake.requests().len(), 1);
    assert_eq!(fake.requests()[0].0, "https://osn.example/v0/score");
}

fn hear_on(core: &Mutex<Core>, now: u64) {
    let mut c = core.lock().unwrap();
    c.datagram(now, &status(StatusFields::default()));
    c.datagram(now, &decode_at(now, -12, "CQ K1ABC FN42"));
}

#[test]
fn stop_sending_on_the_first_run_screen_leaves_nothing_being_sent() {
    let dir = Dir::new("core");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let mut s = core.settings().clone();
    s.server = "https://osn.example".into();
    core.save_settings(s).unwrap();
    assert!(core.settings().send_outcomes && core.settings().show_scores, "a new install");
    core.answer_first_run(true).unwrap();
    // The main switch off (the owner, 2026-12-13); the three below it keep what they say.
    let s = core.settings();
    assert!(s.first_run_seen && s.take_part == Some(false));
    let core = Mutex::new(core);
    {
        let mut c = core.lock().unwrap();
        c.datagram(T0, &status(StatusFields::default()));
        c.datagram(T0, &decode_at(T0, -12, "CQ K1ABC FN42"));
    }
    let fake = Fake::default();
    for dt in [0, 61, 301, 3600] {
        network_pass(&core, &fake, T0 + dt);
    }
    assert!(fake.requests().is_empty());
    let back = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    assert!(back.settings().first_run_seen && back.settings().take_part == Some(false));
}

#[test]
fn carry_on_on_the_first_run_screen_changes_nothing_but_marks_it_seen() {
    let dir = Dir::new("core");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let before = core.settings().clone();
    core.answer_first_run(false).unwrap();
    // Passed on 0.3.0's first screen: never shown the notice for upgraders. Its box for what
    // the radio decodes, ticked, is saved as on, with no notice due (decision 167). The main
    // switch is on (the owner, 2026-12-13). No history was sent under 0.4.0, so it is never
    // asked to send history again (decision 212).
    assert_eq!(*core.settings(), Settings { first_run_seen: true, upgrade_notice: Some(false), send_heard: Some(true), heard_notice: Some(false), take_part: Some(true), history_notice: Some(false), ..before });
}

#[test]
fn settings_that_fail_the_checks_are_not_saved() {
    let f = fixture(|_| {});
    let mut core = f.core.lock().unwrap();
    let mut s = core.settings().clone();
    s.antenna_kind = "longwire".into();
    assert!(core.save_settings(s).is_err());
    assert_eq!(core.settings().antenna_kind, "");
}

#[test]
fn the_ui_is_told_what_to_check_when_nothing_arrives_on_a_port_the_operator_chose() {
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("127.0.0.1".into(), 2238));
    let mut core = f.core.lock().unwrap();
    core.listening(T0, Ok(()));
    assert!(core.view(T0 + 59).listener.ok);
    assert_eq!(core.view(T0 + 1).listener.text, "Listening on 127.0.0.1 port 2238, as set under \"Settings\". Nothing from WSJT-X yet.");
    let quiet = core.view(T0 + 60).listener;
    assert!(!quiet.ok);
    assert_eq!(quiet.text, "Nothing has arrived on 127.0.0.1 port 2238 for a minute. Is WSJT-X, or the program that forwards to this port, running?");

    core.datagram(T0 + 70, b"not wsjt-x");
    assert!(!core.view(T0 + 71).listener.ok, "only WSJT-X's own messages count as hearing it");
    core.datagram(T0 + 70, &status(StatusFields::default()));
    assert!(core.view(T0 + 71).listener.ok);
    assert!(!core.view(T0 + 131).listener.ok);

    core.listening(T0 + 200, Err(BindError::Failed("Cannot assign requested address".into())));
    let failed = core.view(T0 + 201).listener;
    assert!(!failed.ok);
    assert_eq!(failed.text, "Could not listen on 127.0.0.1 port 2238: Cannot assign requested address. Check the address and port under \"Settings\".");
}

const LISTEN_TOO: &str = "If WSJT-X runs on another computer, set it and the programs that listen to it to a multicast address such as 224.0.0.73, or enter the address and port it is forwarded to, such as GridTracker's \"Forward UDP Messages\", under \"Settings\".";

#[test]
fn by_default_wsjtxs_unicast_port_is_never_listened_on() {
    let f = fixture(|_| {});
    let mut core = f.core.lock().unwrap();
    assert_eq!(core.settings().udp_addr, "");
    assert_eq!(core.listen_on(), None, "no settings file from WSJT-X");
    core.wsjtx_udp(Some(("127.0.0.1".into(), 2237)));
    assert_eq!(core.listen_on(), None, "WSJT-X's own unicast port");
    core.wsjtx_udp(Some(("192.168.1.50".into(), 2237)));
    assert_eq!(core.listen_on(), None);
    core.listening(T0, Ok(()));
    let off = core.view(T0 + 1).listener;
    assert_eq!(off.text, format!("Not listening to WSJT-X's UDP port, so it stays free for other programs. {LISTEN_TOO}"));
}

#[test]
fn by_default_wsjtxs_multicast_group_is_joined() {
    let f = fixture(|_| {});
    let mut core = f.core.lock().unwrap();
    core.wsjtx_udp(Some(("224.0.0.73".into(), 2240)));
    assert_eq!(core.listen_on(), Some(("224.0.0.73".to_string(), 2240)));
    core.listening(T0, Ok(()));
    assert_eq!(core.view(T0 + 1).listener.text, "Also listening to WSJT-X's multicast group 224.0.0.73 port 2240. Nothing from WSJT-X yet.");
    core.datagram(T0 + 2, &status(StatusFields::default()));
    assert_eq!(core.view(T0 + 3).listener.text, "Hearing WSJT-X on multicast group 224.0.0.73 port 2240.");
    assert!(core.view(T0 + 70).listener.text.starts_with("Nothing has arrived from WSJT-X on multicast group 224.0.0.73 port 2240 for a minute."));
}

#[test]
fn a_port_in_use_is_named_and_not_listened_to() {
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("127.0.0.1".into(), 2238));
    let mut core = f.core.lock().unwrap();
    core.listening(T0, Err(BindError::Taken(Some("GridTracker".into()))));
    let taken = core.view(T0 + 1).listener;
    assert!(!taken.ok);
    assert_eq!(taken.text, "Port 2238 is in use by GridTracker, so it is not listened to. Choose another port under \"Settings\", or clear the address there to leave WSJT-X's port to other programs.");
    core.listening(T0, Err(BindError::Taken(None)));
    assert!(core.view(T0 + 1).listener.text.starts_with("Port 2238 is in use by another program, so it is not listened to."));
}

#[test]
fn the_operators_own_port_wins_and_wsjtxs_setting_is_told_while_nothing_is_heard() {
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("127.0.0.1".into(), 2238));
    let mut core = f.core.lock().unwrap();
    core.wsjtx_udp(Some(("224.0.0.73".into(), 2237)));
    assert_eq!(core.listen_on(), Some(("127.0.0.1".to_string(), 2238)));
    core.listening(T0, Ok(()));
    assert!(core.view(T0 + 1).listener.text.ends_with(" WSJT-X itself is set to send to 224.0.0.73 port 2237."), "{}", core.view(T0 + 1).listener.text);
    // Heard, as through GridTracker's forward: nothing is wrong.
    core.datagram(T0 + 70, &status(StatusFields::default()));
    assert_eq!(core.view(T0 + 71).listener.text, "Hearing WSJT-X on 127.0.0.1 port 2238.");
}

#[test]
fn a_group_chosen_on_the_port_wsjtx_sends_unicast_to_is_not_joined() {
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("224.0.0.1".into(), 2237));
    let mut core = f.core.lock().unwrap();
    core.wsjtx_udp(Some(("127.0.0.1".into(), 2237)));
    assert_eq!(core.listen_on(), None);
    core.listening(T0, Ok(()));
    assert!(core.view(T0 + 1).listener.text.contains("WSJT-X sends to 127.0.0.1 port 2237, not to the group 224.0.0.1, so the group is not joined"), "{}", core.view(T0 + 1).listener.text);
    core.wsjtx_udp(Some(("224.0.0.1".into(), 2237)));
    assert_eq!(core.listen_on(), Some(("224.0.0.1".to_string(), 2237)));
}

#[test]
fn a_group_wsjtx_will_not_send_to_is_not_followed_and_is_named() {
    let f = fixture(|_| {});
    let mut core = f.core.lock().unwrap();
    core.wsjtx_udp(Some(("239.0.0.1".into(), 2237)));
    assert_eq!(core.listen_on(), None);
    core.listening(T0, Ok(()));
    let refused = "WSJT-X will not send to 239.0.0.1: it refuses multicast groups such as 239.0.0.x. Use 224.0.0.73 or 224.0.0.1 instead.";
    assert!(core.view(T0 + 1).listener.text.contains(refused), "{}", core.view(T0 + 1).listener.text);
    // The same for the operator's own address, whether or not joining takes every address
    // (on Windows the group is also refused for want of a settings file; it is still named).
    for every in [false, true] {
        let f = fixture(|s| s.udp_addr = "225.128.0.5".into());
        let mut core = f.core.lock().unwrap();
        core.set_joins_every_address(every);
        core.listening(T0, Ok(()));
        let text = core.view(T0 + 1).listener.text;
        assert!(text.contains("WSJT-X will not send to 225.128.0.5"), "{every}: {text}");
    }
    // 224.0.0.x and 239.255.x.x are fine.
    for ok in ["224.0.0.1", "239.255.0.1"] {
        let f = fixture(|s| s.udp_addr = ok.into());
        let mut core = f.core.lock().unwrap();
        core.listening(T0, Ok(()));
        assert!(!core.view(T0 + 1).listener.text.contains("will not send"), "{ok}");
    }
}

// A group is joined only where no program sends unicast to its port (review H3): on Windows
// joining binds the port on every address, beside whoever listens there for unicast.

fn sender(name: &str, addr: &str, port: u16) -> Sender {
    Sender { name: name.into(), addr: addr.into(), port }
}

#[test]
fn a_group_is_not_joined_on_a_port_any_program_that_can_be_read_sends_unicast_to() {
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("224.0.0.1".into(), 2237));
    let mut core = f.core.lock().unwrap();
    core.listening(T0, Ok(()));
    for unicast in [sender("JTDX", "127.0.0.1", 2237), sender("WSJT-X - IC-7300", "192.168.1.20", 2237)] {
        let name = unicast.name.clone();
        core.senders(vec![sender("WSJT-X", "224.0.0.1", 2237), unicast]);
        assert_eq!(core.listen_on(), None, "{name}");
        let text = core.view(T0 + 1).listener.text;
        assert!(text.contains(&format!(" {name} sends to ")) && text.contains(&format!("so the group is not joined: on {name}'s own port")), "{text}");
    }
    // Unicast to another port takes nothing from this one.
    core.senders(vec![sender("WSJT-X", "224.0.0.1", 2237), sender("JTDX", "127.0.0.1", 2238)]);
    assert_eq!(core.listen_on(), Some(("224.0.0.1".to_string(), 2237)));
    // A program switched back to unicast: the group is left.
    core.senders(vec![sender("WSJT-X", "127.0.0.1", 2237), sender("JTDX", "127.0.0.1", 2238)]);
    assert_eq!(core.listen_on(), None);
}

#[test]
fn wsjtxs_own_group_is_not_followed_onto_a_port_another_program_sends_unicast_to() {
    let f = fixture(|_| {});
    let mut core = f.core.lock().unwrap();
    core.senders(vec![sender("WSJT-X", "224.0.0.73", 2237), sender("JTDX", "127.0.0.1", 2237)]);
    assert_eq!(core.listen_on(), None);
    core.listening(T0, Ok(()));
    assert!(core.view(T0 + 1).listener.text.contains("JTDX sends to 127.0.0.1 port 2237, not to the group 224.0.0.73, so the group is not joined"), "{}", core.view(T0 + 1).listener.text);
    core.senders(vec![sender("WSJT-X", "224.0.0.73", 2237), sender("JTDX", "224.0.0.73", 2237)]);
    assert_eq!(core.listen_on(), Some(("224.0.0.73".to_string(), 2237)));
}

// With no settings file to read, a group entered on a program's default port is refused where
// joining takes every address (second review M2; owner, 2026-12-09: "Refuse the risky one,
// warn others").

#[test]
fn with_no_settings_file_to_read_a_group_entered_on_the_default_port_is_refused_where_joining_takes_every_address() {
    let refusal = " The Companion cannot read WSJT-X's or JTDX's settings here, so it does not join group 224.0.0.1 on port 2237: on this system that could take another program's messages. Use another port, or let it read WSJT-X's settings.";
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("224.0.0.1".into(), 2237));
    let mut core = f.core.lock().unwrap();
    core.set_joins_every_address(true);
    assert_eq!(core.listen_on(), None);
    core.listening(T0, Ok(()));
    let text = core.view(T0 + 1).listener.text;
    assert!(text.starts_with("Not listening to WSJT-X's UDP port") && text.contains(refusal), "{text}");
    // Bound to the group itself, as on Linux and macOS, it is joined.
    core.set_joins_every_address(false);
    assert_eq!(core.listen_on(), Some(("224.0.0.1".to_string(), 2237)));
    assert!(!core.view(T0 + 1).listener.text.contains("does not join"));
    // With a settings file that says multicast, it is joined.
    core.set_joins_every_address(true);
    core.senders(vec![sender("WSJT-X", "224.0.0.1", 2237)]);
    assert_eq!(core.listen_on(), Some(("224.0.0.1".to_string(), 2237)));
}

#[test]
fn with_no_settings_file_to_read_a_group_entered_on_another_port_is_joined_with_a_note_where_joining_takes_every_address() {
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("224.0.0.1".into(), 2240));
    let mut core = f.core.lock().unwrap();
    core.listening(T0, Ok(()));
    core.set_joins_every_address(true);
    assert_eq!(core.listen_on(), Some(("224.0.0.1".to_string(), 2240)));
    let note = " The Companion cannot read WSJT-X's or JTDX's settings here, so it cannot confirm that nothing sends unicast to port 2240. On Windows, joining the group listens on that port at every address.";
    assert!(core.view(T0 + 1).listener.text.ends_with(note), "{}", core.view(T0 + 1).listener.text);
    core.datagram(T0 + 2, &status(StatusFields::default()));
    assert_eq!(core.view(T0 + 3).listener.text, format!("Hearing WSJT-X on multicast group 224.0.0.1 port 2240.{note}"));
    // Bound to the group itself, as on Linux and macOS, nothing needs saying.
    core.set_joins_every_address(false);
    assert_eq!(core.view(T0 + 3).listener.text, "Hearing WSJT-X on multicast group 224.0.0.1 port 2240.");
    // With a settings file that says multicast, nothing needs saying either.
    core.set_joins_every_address(true);
    core.senders(vec![sender("WSJT-X", "224.0.0.1", 2240)]);
    assert_eq!(core.view(T0 + 3).listener.text, "Hearing WSJT-X on multicast group 224.0.0.1 port 2240.");
}

// An address entered on WSJT-X's or JTDX's own unicast port (review M2) is listened to as
// chosen, and the operator is told what that costs other programs.

#[test]
fn a_unicast_address_entered_on_a_programs_own_port_is_bound_and_its_cost_said() {
    let cost = " Other programs cannot listen on port 2237 while the Companion does. Leave the address empty to keep it free.";
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("127.0.0.1".into(), 2237));
    let mut core = f.core.lock().unwrap();
    core.senders(vec![sender("WSJT-X", "224.0.0.73", 2240), sender("JTDX", "127.0.0.1", 2237)]);
    assert_eq!(core.listen_on(), Some(("127.0.0.1".to_string(), 2237)));
    core.listening(T0, Ok(()));
    core.datagram(T0 + 2, &status(StatusFields::default()));
    assert_eq!(core.view(T0 + 3).listener.text, format!("Hearing WSJT-X on 127.0.0.1 port 2237.{cost}"));
    // With no settings file to read, 2237 is both programs' own default. Unicast is bound
    // with the warning even where joining a group would take every address (owner,
    // 2026-12-09: "warn others").
    core.senders(vec![]);
    assert!(core.view(T0 + 3).listener.text.ends_with(cost));
    core.set_joins_every_address(true);
    assert_eq!(core.listen_on(), Some(("127.0.0.1".to_string(), 2237)));
    assert!(core.view(T0 + 3).listener.text.ends_with(cost));
    // Not bound: nothing is taken, so nothing is said.
    core.listening(T0 + 5, Err(BindError::Taken(Some("GridTracker".into()))));
    assert!(!core.view(T0 + 6).listener.text.contains("Other programs cannot listen"));
    // A forward port, such as GridTracker's 2238, costs nothing.
    let f = fixture(|s| (s.udp_addr, s.udp_port) = ("127.0.0.1".into(), 2238));
    let mut core = f.core.lock().unwrap();
    core.senders(vec![sender("WSJT-X", "127.0.0.1", 2237)]);
    core.listening(T0, Ok(()));
    assert!(!core.view(T0 + 1).listener.text.contains("Other programs cannot listen"), "{}", core.view(T0 + 1).listener.text);
}

#[test]
fn the_first_run_screen_is_only_for_a_first_opening_with_sending_on() {
    // Sending off when the program opens and the screen not yet seen: it is marked seen at
    // once and kept, so turning sending on later never brings it up.
    let dir = Dir::new("core");
    let config = dir.path().join("config");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("settings.json"), "{\"send_outcomes\": false}").unwrap();
    let mut core = Core::open(&config, &dir.path().join("data")).unwrap();
    assert!(core.settings().first_run_seen);
    let on = Settings { send_outcomes: true, ..core.settings().clone() };
    core.save_settings(on).unwrap();
    let again = Core::open(&config, &dir.path().join("data")).unwrap();
    assert!(again.settings().first_run_seen && again.settings().send_outcomes);

    // A new install sends (decision 47) and has not seen the screen; opening writes nothing.
    let fresh = Dir::new("core");
    let core = Core::open(&fresh.path().join("config"), &fresh.path().join("data")).unwrap();
    assert!(!core.settings().first_run_seen && core.settings().send_outcomes);
    assert!(!fresh.path().join("config").join("settings.json").exists());
}

#[test]
fn the_window_is_told_when_records_were_last_taken_by_the_server() {
    let f = fixture(|s| s.send_outcomes = true);
    let reply = Reply { status: 200, body: score_reply(&[("K1ABC", 0.5, false)]), retry_after: None };
    f.core.lock().unwrap().score_done(T0, Ok(reply));
    contact(&f, T0);
    assert_eq!(f.core.lock().unwrap().view(T0 + 90).last_sent, None);
    let fake = Fake::default().unreachable().status(200);
    network_pass(&f.core, &fake, T0 + 100);
    assert_eq!(f.core.lock().unwrap().view(T0 + 101).last_sent, None, "a failed send is not a send");
    network_pass(&f.core, &fake, T0 + 100 + UPLOAD_EVERY_S);
    assert_eq!(f.core.lock().unwrap().view(T0 + 500).last_sent, Some(T0 + 100 + UPLOAD_EVERY_S));
}

#[test]
fn a_server_without_scores_is_named_as_such() {
    let f = fixture(|s| s.show_scores = true);
    hear(&f, T0, &["K1ABC"]);
    network_pass(&f.core, &Fake::default().status(404), T0);
    let note = f.core.lock().unwrap().view(T0).score_note;
    assert!(note.contains("does not offer this yet"), "{note}");
    assert!(!note.contains("404"), "{note}");
}

/// WSJT-X decodes K1ABC at `t`, and the server answers the score request with `fake`.
fn ask_at(f: &Fixture, t: u64, fake: &Fake) {
    hear(f, t, &["K1ABC"]);
    network_pass(&f.core, fake, t);
}

#[test]
fn sending_outcomes_alone_asks_for_scores_and_displays_none() {
    let f = fixture(|s| s.send_outcomes = true);
    let fake = Fake::default().body(200, &score_reply(&[("K1ABC", 0.62, true)]));
    ask_at(&f, T0, &fake);
    let sent = fake.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].1, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"20m","mode":"FT8","targets":[{"call":"K1ABC","snr":-12}],"keep":true}"#);

    let view = f.core.lock().unwrap().view(T0 + 1);
    assert!(view.rows.iter().all(|r| r.p.is_none()), "{:?}", view.rows);
    assert_eq!((view.attribution.as_str(), view.score_note.as_str()), ("", ""));
    assert!(!serde_json::to_string(&view).unwrap().contains("0.62"));

    contact(&f, T0 + 1);
    let outbox = f.core.lock().unwrap().view(T0 + 90).outbox;
    assert!(outbox.contains(r#""p":•••,"shown":false"#), "the record carries the score, marked not shown and masked on screen: {outbox}");
}

// Decision 123: a score the operator was not shown stays unseen in the outbox view too; the
// record posted is the file, unchanged.
#[test]
fn a_score_the_operator_was_not_shown_is_masked_on_screen_and_sent_unchanged() {
    let f = fixture(|s| s.send_outcomes = true);
    ask_at(&f, T0, &Fake::default().body(200, &score_reply(&[("K1ABC", 0.62, true)])));
    contact(&f, T0 + 1);
    let shown = f.core.lock().unwrap().view(T0 + 90).outbox;
    assert!(!shown.contains("0.62"), "{shown}");
    assert!(shown.contains(r#""p":•••,"shown":false"#), "{shown}");

    // The minute's score request, then the batch.
    let post = Fake::default().status(200).status(200);
    network_pass(&f.core, &post, T0 + 100);
    let sent: Vec<_> = post.requests().into_iter().filter(|r| r.0.ends_with("/v0/outcome")).collect();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].1, format!("{{\"records\":[{}]}}", shown.trim_end().replace("•••", "0.62")));
}

#[test]
fn a_score_the_operator_was_shown_is_shown_in_the_outbox_too() {
    let f = fixture(|s| {
        s.send_outcomes = true;
        s.show_scores = true;
    });
    ask_at(&f, T0, &Fake::default().body(200, &score_reply(&[("K1ABC", 0.62, true)])));
    contact(&f, T0 + 1);
    let shown = f.core.lock().unwrap().view(T0 + 90).outbox;
    assert!(shown.contains(r#""p":0.62,"shown":true"#), "{shown}");
}

#[test]
fn with_scores_hidden_a_failed_request_still_backs_off_and_says_calls_make_no_record_until_the_next_success() {
    let f = fixture(|s| s.send_outcomes = true);
    let fake = Fake::default().unreachable().body(200, &score_reply(&[]));
    let mut asked_at = Vec::new();
    let mut notes = Vec::new();
    for dt in 0..180 {
        hear(&f, T0 + dt, &["K1ABC"]);
        let before = fake.requests().len();
        network_pass(&f.core, &fake, T0 + dt);
        if fake.requests().len() > before {
            asked_at.push(dt);
            notes.push(f.core.lock().unwrap().view(T0 + dt).score_note);
        }
    }
    assert_eq!(asked_at, [0, 120]);
    assert_eq!(notes, ["The server could not be reached (no route). Calls made now make no record. Trying again in 2 minutes.", ""]);
}

#[test]
fn with_scores_hidden_a_refusal_is_named_too() {
    let f = fixture(|s| s.send_outcomes = true);
    ask_at(&f, T0, &Fake::default().status(503));
    let note = f.core.lock().unwrap().view(T0).score_note;
    assert_eq!(note, "The server answered 503. Calls made now make no record. Trying again in 2 minutes.");
}

/// The owner, 2026-12-06: no limit. However many counted records an install up to 0.2.0
/// recorded as sent, scores are still asked for (with the server keeping its copy) and the
/// next record is still kept and sent. The analysis, not the program, counts at most 100.
#[test]
fn sending_never_stops_on_its_own() {
    for before in [100, 101, 500] {
        let f = fixture(|s| s.send_outcomes = true);
        let data = f._dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("sent-counted"), before.to_string()).unwrap();
        let fake = Fake::default().body(200, &score_reply(&[("K1ABC", 0.5, false)])).body(200, &score_reply(&[])).status(200);
        ask_at(&f, T0, &fake);
        assert!(fake.requests()[0].1.ends_with(r#""keep":true}"#), "after {before}: {}", fake.requests()[0].1);
        contact(&f, T0);
        assert_eq!(f.core.lock().unwrap().view(T0 + 82).outbox.lines().count(), 1, "after {before}");
        network_pass(&f.core, &fake, T0 + 100);
        let sent = fake.requests();
        assert_eq!(sent.len(), 3, "after {before}: the next score request and the record");
        assert_eq!(sent[1].0, "https://osn.example/v0/score");
        assert_eq!(sent[2].0, "https://osn.example/v0/outcome");
        assert_eq!(f.core.lock().unwrap().view(T0 + 101).outbox, "", "after {before}: taken by the server");
    }
}

#[test]
fn saving_settings_with_scores_hidden_does_not_cut_the_wait_short() {
    let f = fixture(|s| s.send_outcomes = true);
    ask_at(&f, T0, &Fake::default().unreachable());
    let mut core = f.core.lock().unwrap();
    let mut s = core.settings().clone();
    s.power_w = Some(50.0);
    core.save_settings(s).unwrap();
    assert!(core.view(T0 + 1).score_note.contains("Calls made now make no record"), "the failure is still told");
    assert_eq!(core.score_request(T0 + 1), None, "the next request is still two minutes off");
    assert!(core.score_request(T0 + 120).is_some());
}

#[test]
fn a_call_with_no_score_reply_in_the_three_minutes_before_it_makes_no_record() {
    // `contact(f, t)` first calls at t + 15.
    let outbox = |reply_at: Option<(u64, Fake)>, contact_at: u64| {
        let f = fixture(|s| s.send_outcomes = true);
        if let Some((t, fake)) = reply_at {
            ask_at(&f, t, &fake);
        }
        contact(&f, contact_at);
        let text = f.core.lock().unwrap().view(contact_at + 90).outbox;
        text.lines().count()
    };
    let ok = || Fake::default().body(200, &score_reply(&[]));
    assert_eq!(outbox(None, T0), 0, "no reply at all");
    assert_eq!(outbox(Some((T0, ok())), T0 + 165), 1, "a reply 180 seconds before");
    assert_eq!(outbox(Some((T0, ok())), T0 + 166), 0, "a reply 181 seconds before");
    assert_eq!(outbox(Some((T0, Fake::default().unreachable())), T0), 0, "the server could not be reached");
    assert_eq!(outbox(Some((T0, Fake::default().status(503))), T0), 0, "the server refused");
    assert_eq!(outbox(Some((T0, Fake::default().body(200, "not json"))), T0), 0, "the reply was not a score reply");
}

#[test]
fn a_band_change_record_needs_no_score_reply() {
    use osn_companion::core::has_fresh_reply;
    use osn_outcome::{QsyRecord, Record};
    let call = support::call_record("K1ABC", osn_outcome::Init::Me);
    let qsy = Record::Qsy(QsyRecord {
        v: 1, call: "W9XYZ".into(), app: "companion/0.1.2".into(), t: T0, band: "20m".into(), mode: "FT8".into(), me: "EN52".into(),
        dx: "K1ABC".into(), surface: "spots".into(), rule: "new".into(), p: None, shown: None, decoded: true, ok: false, logged: false,
    });
    assert!(has_fresh_reply(&qsy, &[]));
    assert!(!has_fresh_reply(&call, &[]));
    assert!(has_fresh_reply(&call, &[T0 - 180]));
    assert!(!has_fresh_reply(&call, &[T0 - 181, T0 + 1]));
}

#[test]
fn a_vertical_sends_its_mounting_and_radials() {
    let f = fixture(|s| {
        s.send_outcomes = true;
        s.antenna_kind = "vertical".into();
        s.antenna_mount = "ground".into();
        s.antenna_radials = Some(16);
    });
    hear(&f, T0, &[]);
    let (_, body) = f.core.lock().unwrap().station_request().unwrap();
    assert!(body.contains(r#""antenna":{"kind":"vertical","note":"","heightM":null,"direction":null,"gainDbi":null,"mount":"ground","radials":16}"#), "{body}");
}

#[test]
fn records_name_the_program_as_the_server_lists_it() {
    let f = fixture(|s| s.send_outcomes = true);
    ask_at(&f, T0, &Fake::default().body(200, &score_reply(&[])));
    contact(&f, T0);
    let outbox = f.core.lock().unwrap().view(T0 + 90).outbox;
    let app = format!(r#""app":"osn-companion/{}""#, env!("CARGO_PKG_VERSION"));
    assert!(outbox.contains(&app), "{outbox}");
}

#[test]
fn a_score_older_than_the_replys_ttl_is_neither_shown_nor_recorded() {
    let reply = || Fake::default().body(200, &score_reply(&[("K1ABC", 0.62, true)]));
    let f = fixture(|s| s.show_scores = true);
    ask_at(&f, T0, &reply());
    let shown = |now| f.core.lock().unwrap().view(now).rows.iter().find(|r| r.call == "K1ABC").and_then(|r| r.p);
    assert_eq!(shown(T0 + 120), Some(0.62), "good for the reply's ttl");
    assert_eq!(shown(T0 + 121), None, "and no longer");

    // `contact(f, t)` first calls at t + 15; a score reply came within 180 s, so a record is made.
    let recorded = |contact_at: u64| {
        let f = fixture(|s| {
            s.show_scores = true;
            s.send_outcomes = true;
        });
        ask_at(&f, T0, &reply());
        contact(&f, contact_at);
        let outbox = f.core.lock().unwrap().view(contact_at + 90).outbox;
        assert_eq!(outbox.lines().count(), 1, "{outbox}");
        outbox
    };
    assert!(recorded(T0 + 105).contains(r#""p":0.62,"shown":true"#), "a call 120 s after the reply carries its score");
    assert!(recorded(T0 + 106).contains(r#""p":null,"shown":null"#), "a call 121 s after it carries none");
}

/// Puts records waiting to be sent straight into the outbox file.
fn waiting(f: &Fixture, records: &[osn_outcome::Record]) {
    let text: String = records.iter().map(|r| serde_json::to_string(r).unwrap() + "\n").collect();
    let data = f._dir.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("outbox.jsonl"), text).unwrap();
}

/// A call record whose first transmission was at `t`.
fn record_at(dx: &str, t: u64) -> osn_outcome::Record {
    let mut r = support::call_record(dx, osn_outcome::Init::Me);
    if let osn_outcome::Record::Call(c) = &mut r {
        c.t = t;
    }
    r
}

/// Sending on, WSJT-X heard, one record waiting: every kind of request is ready to go.
fn all_due() -> Fixture {
    let f = fixture(|s| {
        s.send_outcomes = true;
        s.show_scores = true;
    });
    hear(&f, T0, &["K1ABC"]);
    waiting(&f, &[record_at("K1ABC", T0)]);
    f
}

/// Whether a score request would go at `now`, with WSJT-X heard just then.
fn score_due(f: &Fixture, now: u64) -> bool {
    hear(f, now, &["K1ABC"]);
    f.core.lock().unwrap().score_request(now).is_some()
}

// Decision 109: after a 429, nothing of that kind until Retry-After has passed.
#[test]
fn a_429_on_a_score_request_holds_score_requests_for_its_retry_after_and_nothing_else() {
    let f = all_due();
    assert!(f.core.lock().unwrap().score_request(T0).is_some());
    f.core.lock().unwrap().score_done(T0, support::limited(Some("1200")));
    for dt in [1, 120, 600, 1199] {
        assert!(!score_due(&f, T0 + dt), "held at +{dt}");
    }
    assert!(score_due(&f, T0 + 1200));
    let note = f.core.lock().unwrap().view(T0).score_note;
    assert!(note.contains("20 minutes"), "{note}");

    let f = all_due();
    f.core.lock().unwrap().score_done(T0, support::limited(Some("1200")));
    assert!(f.core.lock().unwrap().upload_request(T0 + 1).is_some(), "uploads are not held");
    let fake = Fake::default().status(200);
    assert!(save_at(&f, &fake, T0 + 1, |s| s.power_w = Some(10.0)).unwrap().good, "station details are not held");
    assert_eq!(fake.requests().len(), 1);
}

#[test]
fn a_429_on_an_upload_holds_uploads_for_its_retry_after_and_nothing_else() {
    let f = all_due();
    let (_, batch) = f.core.lock().unwrap().upload_request(T0).unwrap();
    f.core.lock().unwrap().upload_done(T0, &batch, support::limited(Some("1200")));
    for dt in [1, 300, 600, 1199] {
        assert!(f.core.lock().unwrap().upload_request(T0 + dt).is_none(), "held at +{dt}");
    }
    let note = f.core.lock().unwrap().view(T0).upload_note;
    assert!(note.contains("20 minutes"), "{note}");
    assert!(score_due(&f, T0 + 1), "score requests are not held");
    let fake = Fake::default().status(200);
    assert!(save_at(&f, &fake, T0 + 2, |s| s.power_w = Some(10.0)).unwrap().good, "station details are not held");
    assert!(f.core.lock().unwrap().upload_request(T0 + 1200).is_some());
}

#[test]
fn a_429_on_station_details_holds_them_for_its_retry_after_and_nothing_else() {
    let f = all_due();
    let fake = Fake::default().limited(Some("1200")).status(200);
    assert!(!save_at(&f, &fake, T0, |s| s.power_w = Some(10.0)).unwrap().good);
    let saved = save_at(&f, &fake, T0 + 600, |s| s.power_w = Some(20.0)).unwrap();
    assert!(!saved.good);
    assert_eq!(fake.requests().len(), 1, "nothing posted while held: {}", saved.note);
    assert!(score_due(&f, T0 + 1), "score requests are not held");
    assert!(f.core.lock().unwrap().upload_request(T0 + 1).is_some(), "uploads are not held");
    assert!(save_at(&f, &fake, T0 + 1200, |_| {}).unwrap().good);
    assert_eq!(fake.requests().len(), 2);
}

#[test]
fn a_429_with_no_or_a_bad_retry_after_falls_back_to_the_usual_waits() {
    for header in [None, Some(""), Some("soon"), Some("-5"), Some("Wed, 21 Oct 2026 07:28:00 GMT")] {
        let f = all_due();
        assert!(f.core.lock().unwrap().score_request(T0).is_some());
        f.core.lock().unwrap().score_done(T0, support::limited(header));
        assert!(!score_due(&f, T0 + 119), "{header:?}");
        assert!(score_due(&f, T0 + 120), "{header:?}: the usual doubling, from 60 to 120 seconds");

        let (_, batch) = f.core.lock().unwrap().upload_request(T0).unwrap();
        f.core.lock().unwrap().upload_done(T0, &batch, support::limited(header));
        assert!(f.core.lock().unwrap().upload_request(T0 + UPLOAD_EVERY_S - 1).is_none(), "{header:?}");
        assert!(f.core.lock().unwrap().upload_request(T0 + UPLOAD_EVERY_S).is_some(), "{header:?}");

        let fake = Fake::default().limited(header).status(200);
        save_at(&f, &fake, T0, |s| s.power_w = Some(10.0)).unwrap();
        assert!(save_at(&f, &fake, T0 + 1, |_| {}).unwrap().good, "{header:?}: station details are sent on the next Save, as before");
    }
}

#[test]
fn records_dropped_from_the_outbox_are_counted_in_the_status_line() {
    let f = all_due();
    let six_days = 6 * 86_400;
    waiting(&f, &[record_at("K1AAA", T0 - six_days - 1), record_at("K1AAB", T0 - six_days - 5), record_at("K1ABC", T0)]);
    let (_, batch) = f.core.lock().unwrap().upload_request(T0).unwrap();
    assert_eq!(batch.len(), 1, "records more than six days old are dropped before an upload");
    let note = f.core.lock().unwrap().view(T0).upload_note;
    assert!(note.contains("2 waiting record(s) were dropped"), "{note}");

    let f = fixture(|s| s.send_outcomes = true);
    let full: Vec<_> = (0..500).map(|i| record_at(&format!("K1A{i:03}"), T0)).collect();
    waiting(&f, &full);
    f.core.lock().unwrap().score_done(T0, support::empty_score_reply());
    contact(&f, T0);
    let view = f.core.lock().unwrap().view(T0 + 90);
    assert_eq!(view.outbox.lines().count(), 500, "at most 500 are kept");
    assert!(!view.outbox.contains("K1A000"), "the oldest went");
    assert!(view.outbox.lines().last().unwrap().contains("\"dx\":\"K1ABC\""), "the newest stayed");
    assert!(view.upload_note.contains("1 waiting record(s) were dropped"), "{}", view.upload_note);
}

/// The operator picks `call` in WSJT-X: the DX call is set and the first message is ready.
fn select(f: &Fixture, now: u64, call: &str) {
    let text = format!("{call} W9XYZ EN52");
    f.core.lock().unwrap().datagram(now, &status(StatusFields { dx_call: call, tx_enabled: true, tx_message: Some(&text), ..Default::default() }));
}

fn decoded(f: &Fixture, now: u64, call: &str, snr: i32) {
    f.core.lock().unwrap().datagram(now, &decode_at(now, snr, &format!("CQ {call} FN42")));
}

/// Runs a network pass each second from `T0` to `T0 + until`, `script` first, and gives the
/// seconds at which a score request went out.
fn asked_at(f: &Fixture, fake: &Fake, until: u64, mut script: impl FnMut(&Fixture, u64)) -> Vec<u64> {
    let mut at = Vec::new();
    for dt in 0..=until {
        script(f, T0 + dt);
        let before = fake.requests().len();
        network_pass(&f.core, fake, T0 + dt);
        if fake.requests().len() > before {
            at.push(dt);
        }
    }
    at
}

fn targets(body: &str) -> serde_json::Value {
    serde_json::from_str::<serde_json::Value>(body).unwrap()["targets"].clone()
}

// Decision 117, Companion 0.2.4: the dB of a decode on this band and mode, at most 300 s old.
#[test]
fn a_request_carries_the_db_of_decodes_on_its_own_band_and_mode_only() {
    let f = fixture(|s| s.show_scores = true);
    let fake = Fake::default().body(200, &score_reply(&[])).body(200, &score_reply(&[]));
    f.core.lock().unwrap().datagram(T0, &status(StatusFields::default()));
    decoded(&f, T0, "K1ABC", -12);
    f.core.lock().unwrap().datagram(T0 + 10, &status(StatusFields { dial_hz: 7_074_000, ..Default::default() }));
    decoded(&f, T0 + 10, "DL1XYZ", -20);
    network_pass(&f.core, &fake, T0 + 11);
    f.core.lock().unwrap().datagram(T0 + 20, &status(StatusFields { mode: "FT4", dial_hz: 7_047_500, ..Default::default() }));
    decoded(&f, T0 + 20, "JA1XYZ", 4);
    network_pass(&f.core, &fake, T0 + 71);
    let sent = fake.requests();
    assert_eq!(sent[0].1, r#"{"v":1,"call":"W9XYZ","grid":"EN52","band":"40m","mode":"FT8","targets":[{"call":"DL1XYZ","snr":-20}],"keep":false}"#);
    assert_eq!(targets(&sent[1].1), serde_json::json!([{"call": "JA1XYZ", "snr": 4}]), "FT4 lists FT4 decodes only");
    let rows: Vec<String> = f.core.lock().unwrap().view(T0 + 71).rows.into_iter().map(|r| r.call).collect();
    assert_eq!(rows, ["JA1XYZ"], "the window lists this band and mode too");
}

#[test]
fn calling_a_station_not_in_the_last_request_asks_at_once_and_only_once() {
    let f = fixture(|s| s.show_scores = true);
    let fake = Fake::default();
    let fake = (0..4).fold(fake, |fake, _| fake.body(200, &score_reply(&[])));
    let at = asked_at(&f, &fake, 110, |f, t| match t - T0 {
        0 => {
            f.core.lock().unwrap().datagram(t, &status(StatusFields::default()));
            decoded(f, t, "K1ABC", -12);
        }
        20 => {
            decoded(f, t, "DL1XYZ", -7);
            select(f, t, "DL1XYZ");
        }
        30 => select(f, t, "K1ABC"), // in the last request: no need to ask
        35 => select(f, t, "JA1XYZ"), // not decoded here: never sent, so no early request either
        _ => {}
    });
    assert_eq!(at, [0, 20, 80], "then once a minute again");
    let sent = fake.requests();
    assert_eq!(targets(&sent[1].1), serde_json::json!([{"call": "DL1XYZ", "snr": -7}, {"call": "K1ABC", "snr": -12}]));
    assert_eq!(targets(&sent[2].1), serde_json::json!([{"call": "DL1XYZ", "snr": -7}, {"call": "K1ABC", "snr": -12}]), "the undecoded station is not sent");
}

/// `n` stations that all sort before any W call, decoded at `now` on the default band.
fn hear_many(f: &Fixture, now: u64, n: usize) {
    let calls: Vec<String> = (0..n).map(|i| format!("K1A{i:03}")).collect();
    hear(f, now, &calls.iter().map(String::as_str).collect::<Vec<_>>());
}

#[test]
fn a_station_already_asked_for_early_is_not_asked_for_early_again() {
    let f = fixture(|s| s.show_scores = true);
    let fake = (0..4).fold(Fake::default(), |fake, _| fake.body(200, &score_reply(&[])));
    let at = asked_at(&f, &fake, 150, |f, t| match t - T0 {
        0 => hear_many(f, t, 250),
        20 => {
            decoded(f, t, "W1ZZZ", -5);
            select(f, t, "W1ZZZ");
        }
        21 => f.core.lock().unwrap().datagram(t, &tx("CQ W9XYZ EN52", false)),
        100 => select(f, t, "W1ZZZ"), // cut from the request at 80, but asked for early once already
        _ => {}
    });
    assert_eq!(at, [0, 20, 80, 140]);
    let at_80 = targets(&fake.requests()[2].1);
    assert_eq!(at_80.as_array().unwrap().len(), 250);
    assert!(!at_80.to_string().contains("W1ZZZ"), "sorted last, past the 250");
}

// Review of 0.2.4, finding 4: the station being called is never cut by the target limit (250 since decision 219).
#[test]
fn the_station_being_called_goes_first_with_its_db_and_is_never_cut_by_the_limit() {
    let f = fixture(|s| s.show_scores = true);
    hear_many(&f, T0, 300);
    decoded(&f, T0, "W1ZZZ", -5);
    select(&f, T0, "W1ZZZ");
    let (_, body) = f.core.lock().unwrap().score_request(T0).unwrap();
    let sent = targets(&body);
    assert_eq!(sent.as_array().unwrap().len(), 250);
    assert_eq!(sent[0], serde_json::json!({"call": "W1ZZZ", "snr": -5}));
    assert_eq!(sent[1], serde_json::json!({"call": "K1A000", "snr": -12}));
}

#[test]
fn a_station_cut_by_the_limit_still_gets_its_early_request() {
    let f = fixture(|s| s.show_scores = true);
    let fake = (0..2).fold(Fake::default(), |fake, _| fake.body(200, &score_reply(&[])));
    let at = asked_at(&f, &fake, 30, |f, t| match t - T0 {
        0 => hear_many(f, t, 300),
        20 => select(f, t, "K1A270"), // decoded at 0, but past the 250 the request at 0 named
        _ => {}
    });
    assert_eq!(at, [0, 20]);
    assert_eq!(targets(&fake.requests()[1].1)[0], serde_json::json!({"call": "K1A270", "snr": -12}));
}

// Review of 0.2.4, finding 5 (owner, 2026-12-06: "send it only when decoded"): the station
// being called goes only if decoded on this band and mode within 300 s, never plain or stale.
#[test]
fn the_station_being_called_is_sent_only_while_decoded_here_in_the_last_300_seconds() {
    let f = fixture(|s| s.show_scores = true);
    // 13 s into a slot, where a decode arriving then is placed (one clock for every source).
    let t0 = T0 + 13;
    hear(&f, t0, &["K1ABC"]);
    decoded(&f, t0, "JA1XYZ", -3);
    assert!(f.core.lock().unwrap().score_request(t0).is_some());
    decoded(&f, t0 + 300, "K1ABC", -12);
    select(&f, t0 + 300, "JA1XYZ");
    let (_, body) = f.core.lock().unwrap().score_request(t0 + 300).unwrap();
    assert_eq!(targets(&body), serde_json::json!([{"call": "JA1XYZ", "snr": -3}, {"call": "K1ABC", "snr": -12}]), "300 s old is still in");
    let (_, body) = f.core.lock().unwrap().score_request(t0 + 360).unwrap();
    assert_eq!(targets(&body), serde_json::json!([{"call": "K1ABC", "snr": -12}]), "360 s old: a stale DX call is not sent");
}

#[test]
fn an_undecoded_station_being_called_brings_no_early_request() {
    let f = fixture(|s| s.show_scores = true);
    hear(&f, T0, &["K1ABC"]);
    assert!(f.core.lock().unwrap().score_request(T0).is_some());
    select(&f, T0 + 30, "JA1XYZ");
    assert!(f.core.lock().unwrap().score_request(T0 + 30).is_none());
    let (_, body) = f.core.lock().unwrap().score_request(T0 + 60).unwrap();
    assert_eq!(targets(&body), serde_json::json!([{"call": "K1ABC", "snr": -12}]));
}

#[test]
fn calling_a_new_station_does_not_cut_short_a_retry_after_or_a_failure_wait() {
    for (reply, wait) in [(support::limited(Some("1200")), 1200), (Err("no route".to_string()), 120)] {
        let f = fixture(|s| s.show_scores = true);
        hear(&f, T0, &["K1ABC"]);
        assert!(f.core.lock().unwrap().score_request(T0).is_some());
        f.core.lock().unwrap().score_done(T0, reply);
        for dt in [30, 60, wait - 1] {
            decoded(&f, T0 + dt, "DL1XYZ", -7);
            select(&f, T0 + dt, "DL1XYZ");
            assert!(f.core.lock().unwrap().score_request(T0 + dt).is_none(), "held at +{dt} of {wait}");
        }
        assert!(f.core.lock().unwrap().score_request(T0 + wait).is_some());
    }
}

#[test]
fn a_station_picked_with_nothing_decoded_asks_for_nothing() {
    let f = fixture(|s| s.show_scores = true);
    select(&f, T0, "K1ABC");
    assert!(f.core.lock().unwrap().score_request(T0).is_none());
}

// Decision 121's follow-up: the server refuses an operator's own callsign that is not shaped as
// an amateur callsign, so the Companion asks nothing and sends nothing under one, and says why.
#[test]
fn nothing_is_asked_or_sent_under_a_callsign_not_shaped_as_an_amateur_one() {
    let f = fixture(|s| {
        s.send_outcomes = true;
        s.show_scores = true;
    });
    {
        let mut core = f.core.lock().unwrap();
        core.datagram(T0, &status(StatusFields { de_call: "14PAT737", ..Default::default() }));
        core.datagram(T0, &decode_at(T0, -12, "CQ K1ABC FN42"));
    }
    let fake = Fake::default();
    network_pass(&f.core, &fake, T0);
    network_pass(&f.core, &fake, T0 + SCORE_EVERY_S);
    assert!(fake.requests().is_empty(), "{:?}", fake.requests());
    let note = f.core.lock().unwrap().view(T0 + 1).score_note;
    assert!(note.contains("14PAT737") && note.contains("not shaped as an amateur callsign"), "{note}");
    let why = f.core.lock().unwrap().station_request().unwrap_err();
    assert!(why.contains("not shaped as an amateur callsign"), "{why}");

    // Corrected in WSJT-X, the next request goes and the line is gone.
    hear(&f, T0 + 2 * SCORE_EVERY_S, &["K1ABC"]);
    let fake = Fake::default().body(200, &score_reply(&[]));
    network_pass(&f.core, &fake, T0 + 2 * SCORE_EVERY_S);
    assert_eq!(fake.requests().len(), 1);
    assert!(fake.requests()[0].1.contains(r#""call":"W9XYZ""#));
    assert_eq!(f.core.lock().unwrap().view(T0 + 2 * SCORE_EVERY_S).score_note, "");
}

#[test]
fn a_portable_callsign_is_asked_under() {
    let f = fixture(|s| s.show_scores = true);
    {
        let mut core = f.core.lock().unwrap();
        core.datagram(T0, &status(StatusFields { de_call: "VE3/W9XYZ", ..Default::default() }));
        core.datagram(T0, &decode_at(T0, -12, "CQ K1ABC FN42"));
    }
    let fake = Fake::default().body(200, &score_reply(&[]));
    network_pass(&f.core, &fake, T0);
    assert_eq!(fake.requests().len(), 1);
    assert_eq!(f.core.lock().unwrap().view(T0).score_note, "");
}

// The update check: "Ask, then install" (the owner, 2026-12-08). The program asks whether a
// newer version exists; nothing is downloaded or installed until the operator presses Install.

#[test]
fn the_update_check_is_due_at_start_and_then_once_a_day() {
    let f = fixture(|s| s.show_scores = true);
    let mut core = f.core.lock().unwrap();
    assert!(core.update_check_due(T0));
    assert!(!core.update_check_due(T0));
    assert!(!core.update_check_due(T0 + UPDATE_EVERY_S - 1));
    assert!(core.update_check_due(T0 + UPDATE_EVERY_S));
    assert!(!core.update_check_due(T0 + UPDATE_EVERY_S + 1));
}

#[test]
fn no_update_check_before_the_first_screen_is_answered() {
    // Decision 102: nothing leaves the computer, by any route, until it is answered.
    let f = fixture(|s| {
        s.send_outcomes = true;
        s.first_run_seen = false;
    });
    assert!(!f.core.lock().unwrap().update_check_due(T0));
    f.core.lock().unwrap().answer_first_run(false).unwrap();
    assert!(f.core.lock().unwrap().update_check_due(T0 + 1));
}

#[test]
fn the_update_check_runs_with_both_switches_off() {
    // The owner, 2026-12-08: the switches govern what goes to the server, not the update check.
    let f = fixture(|_| {});
    assert!(f.core.lock().unwrap().update_check_due(T0));
}

#[test]
fn a_newer_version_is_offered_and_nothing_else_is() {
    let f = fixture(|s| s.show_scores = true);
    let mut core = f.core.lock().unwrap();
    assert_eq!(core.view(T0).update, None);
    core.update_checked(Ok(Some("0.2.8".into())));
    assert_eq!(core.view(T0).update, Some(UpdateView { version: "0.2.8".into(), installing: false, note: String::new() }));
    // Up to date: nothing offered.
    core.update_checked(Ok(None));
    assert_eq!(core.view(T0).update, None);
    // A failed check is silent: nothing offered, no words.
    core.update_checked(Ok(Some("0.2.8".into())));
    core.update_checked(Err("no network".into()));
    assert_eq!(core.view(T0).update, None);
}

#[test]
fn install_runs_only_for_an_offered_version_and_only_once() {
    let f = fixture(|s| s.show_scores = true);
    let mut core = f.core.lock().unwrap();
    assert_eq!(core.install_started(), None, "nothing offered, nothing installed");
    core.update_checked(Ok(Some("0.2.8".into())));
    assert_eq!(core.install_started(), Some("0.2.8".into()));
    assert_eq!(core.view(T0).update, Some(UpdateView { version: "0.2.8".into(), installing: true, note: String::new() }));
    assert_eq!(core.install_started(), None, "a second press while installing does nothing");
    // No check while installing, and a check's answer does not withdraw the offer under it.
    assert!(!core.update_check_due(T0 + 10 * UPDATE_EVERY_S));
}

#[test]
fn a_failed_install_says_so_in_one_short_line_and_can_be_tried_again() {
    let f = fixture(|s| s.show_scores = true);
    let mut core = f.core.lock().unwrap();
    core.update_checked(Ok(Some("0.2.8".into())));
    core.install_started();
    core.install_failed("the signature did not match");
    let view = core.view(T0).update.unwrap();
    assert!(!view.installing);
    assert_eq!(view.note, "The update could not be installed: the signature did not match.");
    assert_eq!(core.install_started(), Some("0.2.8".into()));
    assert_eq!(core.view(T0).update.unwrap().note, "", "the line goes when it is tried again");
}

// The one-time notice for upgraders from 0.2.x (the owner, 2026-12-09, review M1).

fn opened_with(saved: &str) -> (Dir, Core) {
    let dir = Dir::new("core");
    let config = dir.path().join("config");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("settings.json"), saved).unwrap();
    let core = Core::open(&config, &dir.path().join("data")).unwrap();
    (dir, core)
}

fn reopen(dir: &Dir) -> Core {
    Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap()
}

#[test]
fn one_who_passed_the_first_screen_under_0_2_sees_the_notice_until_ok_is_pressed() {
    // Settings as 0.2.x left them: the first screen answered, no file read yet.
    let (dir, mut core) = opened_with(r#"{"first_run_seen": true, "send_outcomes": true}"#);
    assert!(core.view(T0).upgrade_notice);
    // Reading the files does not wait for OK.
    assert_eq!(core.files_floor(T0), Some(T0));
    // Not pressed yet: it is still due after a restart, files read or not.
    let mut core = reopen(&dir);
    assert!(core.view(T0).upgrade_notice);
    // The window's own saves never clear or set it.
    let mut from_window = core.settings().clone();
    from_window.upgrade_notice = None;
    core.save_settings(from_window).unwrap();
    assert!(core.view(T0).upgrade_notice);
    core.upgrade_notice_seen().unwrap();
    assert!(!core.view(T0).upgrade_notice);
    assert!(!reopen(&dir).view(T0).upgrade_notice, "never again");
}

#[test]
fn one_upgrading_with_sending_off_sees_the_notice_too() {
    let (_dir, core) = opened_with(r#"{"send_outcomes": false}"#);
    assert!(core.view(T0).upgrade_notice);
}

#[test]
fn a_fresh_install_never_sees_the_upgrade_notice() {
    let dir = Dir::new("core");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    assert!(!core.view(T0).upgrade_notice);
    core.answer_first_run(false).unwrap();
    core.files_floor(T0);
    assert!(!core.view(T0).upgrade_notice);
    assert!(!reopen(&dir).view(T0).upgrade_notice);
    // One who pressed "Stop sending" on 0.3.0's first screen is not an upgrader either.
    let dir = Dir::new("core");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    core.answer_first_run(true).unwrap();
    assert!(!reopen(&dir).view(T0).upgrade_notice);
}
