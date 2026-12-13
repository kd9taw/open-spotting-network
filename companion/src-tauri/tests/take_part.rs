//! The main switch, "Take part in OSN" (the owner, 2026-12-13). Off, nothing at all is sent
//! or kept: no outcome records, no decodes, no score requests, whatever the three switches
//! under it say. On, each of those three applies as before. An install from before the switch
//! has it on if any of the three was on; every saved "off" stays off. A new install has it on
//! after "Carry on" and off after "Stop sending".
mod support;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use osn_companion::core::{self, network_pass, Core};
use osn_companion::settings::Settings;
use support::wsjtx::*;
use support::{decode_at, Dir, Fake, T0};

const SCORE: &str = "https://osn.example/v0/score";
const OUTCOME: &str = "https://osn.example/v0/outcome";
const HEARD: &str = "https://osn.example/v0/heard";

struct Station {
    dir: Dir,
    core: Mutex<Core>,
}

impl Station {
    fn config(&self) -> PathBuf {
        self.dir.path().join("config")
    }
    fn data(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    /// First screen passed, the switches as given, then one outcome record and one batch of
    /// decodes put waiting, and WSJT-X heard decoding: every kind of request could go.
    fn new(take_part: bool, outcomes: bool, scores: bool, heard: bool) -> Station {
        let dir = Dir::new("take-part");
        let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
        core.answer_first_run_heard(false, heard).unwrap();
        let s = Settings { server: "https://osn.example".into(), send_outcomes: outcomes, show_scores: scores, take_part: Some(take_part), ..core.settings().clone() };
        core.save_settings(s).unwrap();
        let station = Station { dir, core: Mutex::new(core) };
        station.put_waiting();
        station.reopen();
        station
    }

    fn put_waiting(&self) {
        fs::create_dir_all(self.data()).unwrap();
        let record = serde_json::to_string(&support::call_record("Q0AAA", osn_outcome::Init::Me)).unwrap();
        fs::write(self.data().join("outbox.jsonl"), record + "\n").unwrap();
        let batch = format!(r#"{{"v":1,"kind":"heard","call":"Q0RX","me":"EN52","app":"osn-companion/0.4.0","src":"WSJT-X","band":"20m","dial":14074000,"mode":"FT8","slots":[{{"t":{T0},"dec":[]}}]}}"#);
        fs::write(self.data().join("heard.jsonl"), batch + "\n").unwrap();
    }

    fn reopen(&self) {
        let mut core = Core::open(&self.config(), &self.data()).unwrap();
        core.datagram(T0, &status(StatusFields::default()));
        core.datagram(T0, &decode_at(T0, -12, "CQ Q0AAA FN42"));
        *self.core.lock().unwrap() = core;
    }

    fn set(&self, change: impl FnOnce(&mut Settings)) {
        let mut s = self.core.lock().unwrap().settings().clone();
        change(&mut s);
        self.core.lock().unwrap().save_settings(s).unwrap();
    }

    /// Where requests went, over an hour.
    fn sent(&self) -> Vec<String> {
        let http = (0..20).fold(Fake::default(), |f, _| f.status(200));
        for dt in [0, 61, 301, 3600] {
            network_pass(&self.core, &http, T0 + dt);
            core::heard_pass(&self.core, &http, T0 + dt);
        }
        let mut urls: Vec<String> = http.requests().into_iter().map(|(url, _)| url).collect();
        urls.sort();
        urls.dedup();
        urls
    }
}

#[test]
fn off_sends_nothing_on_any_path_whatever_the_three_switches_say() {
    let s = Station::new(false, true, true, true);
    assert_eq!(s.sent(), Vec::<String>::new());
}

#[test]
fn on_each_of_the_three_switches_applies_as_before() {
    for outcomes in [false, true] {
        for scores in [false, true] {
            for heard in [false, true] {
                let s = Station::new(true, outcomes, scores, heard);
                let mut want: Vec<&str> = Vec::new();
                if outcomes {
                    want.push(OUTCOME);
                }
                if outcomes || scores {
                    want.push(SCORE);
                }
                if heard {
                    want.push(HEARD);
                }
                want.sort();
                assert_eq!(s.sent(), want, "outcomes {outcomes}, scores {scores}, heard {heard}");
            }
        }
    }
}

#[test]
fn turned_off_in_the_window_it_stops_everything_and_keeps_no_decodes() {
    let s = Station::new(true, true, true, true);
    s.set(|s| s.take_part = Some(false));
    assert!(!s.data().join("heard.jsonl").exists(), "decodes waiting are dropped");
    assert_eq!(s.sent(), Vec::<String>::new());
    let view = s.core.lock().unwrap().view(T0);
    assert!(!view.heard.on);
    // The three keep what they say, for when it is turned on again.
    let kept = s.core.lock().unwrap().settings().clone();
    assert!(kept.send_outcomes && kept.show_scores && kept.send_heard == Some(true));
}

/// Settings as a version before the main switch left them: first screen passed, the three
/// switches as given (`None` for `send_heard`: from before the `heard` record too).
fn left_before(outcomes: bool, scores: bool, heard: Option<bool>) -> Station {
    let s = Station::new(true, outcomes, scores, heard == Some(true));
    let file = s.config().join("settings.json");
    let mut json: serde_json::Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    let o = json.as_object_mut().unwrap();
    o.remove("take_part");
    match heard {
        Some(h) => o.insert("send_heard".into(), h.into()),
        None => o.remove("send_heard"),
    };
    fs::write(&file, json.to_string()).unwrap();
    s.reopen();
    s
}

#[test]
fn an_install_from_before_is_on_if_any_switch_was_on_and_every_off_stays_off() {
    for outcomes in [false, true] {
        for scores in [false, true] {
            for heard in [None, Some(false), Some(true)] {
                let s = left_before(outcomes, scores, heard);
                let settings = s.core.lock().unwrap().settings().clone();
                // From before the `heard` record: on only if outcomes were (decision 167).
                let heard_now = heard.unwrap_or(outcomes);
                let case = format!("outcomes {outcomes}, scores {scores}, heard {heard:?}");
                assert_eq!(settings.take_part, Some(outcomes || scores || heard_now), "{case}");
                assert_eq!((settings.send_outcomes, settings.show_scores, settings.send_heard), (outcomes, scores, Some(heard_now)), "{case}");
                // Kept at once, and the same after a restart.
                let on_disk = Settings::load(&s.config().join("settings.json"));
                assert_eq!(on_disk.take_part, settings.take_part, "{case}");
            }
        }
    }
}

#[test]
fn a_new_install_is_on_after_carry_on_and_off_after_stop_sending() {
    for (stop, on) in [(false, true), (true, false)] {
        let dir = Dir::new("take-part-new");
        let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
        assert_eq!(core.settings().take_part, None, "not answered yet");
        core.answer_first_run(stop).unwrap();
        assert_eq!(core.settings().take_part, Some(on), "stop {stop}");
        let again = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
        assert_eq!(again.settings().take_part, Some(on), "kept, stop {stop}");
    }
}

/// "Stop sending" is the main switch turned off: the three keep their defaults (and the box
/// for decodes as it was left), so that turning it on later takes part as a "Carry on" would.
#[test]
fn stop_sending_turns_off_the_main_switch_and_sends_nothing() {
    let dir = Dir::new("take-part-stop");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let s = Settings { server: "https://osn.example".into(), ..core.settings().clone() };
    core.save_settings(s).unwrap();
    core.answer_first_run_heard(true, true).unwrap();
    let s = core.settings().clone();
    assert_eq!((s.take_part, s.send_outcomes, s.show_scores, s.send_heard), (Some(false), true, true, Some(true)));
    let station = Station { dir, core: Mutex::new(core) };
    station.put_waiting();
    station.reopen();
    assert_eq!(station.sent(), Vec::<String>::new());
}
