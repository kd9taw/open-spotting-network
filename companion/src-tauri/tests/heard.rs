//! The `heard` record in the Companion: what the radio decoded, sent once a minute while the
//! switch is on (decisions 160 and 167). Its consent: on for a new install unless the box on
//! the first screen is unticked, turned on with a notice for an install that passed the first
//! screen before, a saved "off" kept, and nothing sent before the first screen is passed. Its
//! outbox: durable, retried, and never sending a batch again once the server took it. Its
//! sources: the files and the shared multicast group the Companion already reads, never a
//! port of its own. Made-up Q0 callsigns only.
mod support;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use osn_companion::core::{self, Core};
use osn_companion::files::{Program, Reader};
use osn_companion::heard_outbox::{self, HeardOutbox};
use osn_companion::http::Reply;
use osn_companion::settings::Settings;
use osn_wsjtx::ProgramSettings;
use support::{Dir, Fake, T0};

/// `yyMMdd_hhmmss`, as WSJT-X stamps a line of ALL.TXT.
fn stamp(t: u64) -> String {
    let days = (t / 86_400) as i64;
    let s = t % 86_400;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{:02}{m:02}{d:02}_{:02}{:02}{:02}", y % 100, s / 3600, s % 3600 / 60, s % 60)
}

fn rx(slot_start: u64, message: &str) -> String {
    format!("{}    14.074 Rx FT8    -12  0.1 1234 {message}\n", stamp(slot_start))
}

fn append(path: &Path, text: &str) {
    OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
}

fn ok(accepted: usize) -> Result<Reply, String> {
    Ok(Reply { status: 200, body: format!(r#"{{"accepted":{accepted},"refused":[]}}"#), retry_after: None })
}

fn reply(status: u16, body: &str, retry_after: Option<&str>) -> Result<Reply, String> {
    Ok(Reply { status, body: body.to_string(), retry_after: retry_after.map(str::to_string) })
}

const OFF: &str = r#"{"why":"heard: not being collected now; keep the batches and send them later"}"#;

struct Station {
    _dir: Dir,
    dir: PathBuf,
    core: Core,
    reader: Reader,
    folder: PathBuf,
}

impl Station {
    /// A new install, its first screen not yet answered, with WSJT-X's folder and settings.
    fn unanswered() -> Station {
        let dir = Dir::new("heard");
        let path = dir.path().to_path_buf();
        let mut core = Core::open(&path.join("config"), &path.join("data")).unwrap();
        let settings = Settings { server: "https://osn.example".into(), ..core.settings().clone() };
        core.save_settings(settings).unwrap();
        let folder = path.join("WSJT-X");
        fs::create_dir_all(&folder).unwrap();
        append(&folder.join("ALL.TXT"), "");
        let reader = Reader::new(&path.join("data"));
        let mut s = Station { _dir: dir, dir: path, core, reader, folder };
        s.identify();
        s
    }

    /// Passed the first screen with the box as given.
    fn answered(heard: bool) -> Station {
        let mut s = Station::unanswered();
        s.core.answer_first_run_heard(false, heard).unwrap();
        s
    }

    fn identify(&mut self) {
        self.core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("Q0RX".into()), my_grid: Some("EN52wa".into()), ..Default::default() }));
    }

    /// The program opened again on the same folders, as after an update or a restart.
    fn reopen(&mut self) {
        self.core = Core::open(&self.dir.join("config"), &self.dir.join("data")).unwrap();
        self.reader = Reader::new(&self.dir.join("data"));
        self.identify();
    }

    fn poll(&mut self, now: u64) {
        let found = [(Program::Wsjtx, self.folder.clone())];
        self.core.poll_files(&mut self.reader, now, &found);
    }

    /// One decoded FT8 period at `t`, read from ALL.TXT and settled into a batch a minute on.
    fn decode_period(&mut self, t: u64, message: &str) {
        append(&self.folder.join("ALL.TXT"), &rx(t, message));
        self.poll(t + 14);
        self.core.tick(t + 60);
    }

    fn outbox(&self) -> HeardOutbox {
        HeardOutbox::new(&self.dir.join("data"))
    }

    fn settings_file(&self) -> PathBuf {
        self.dir.join("config").join("settings.json")
    }
}

/// Settings as a version before the `heard` record left them: first screen passed, and
/// whatever `edit` changes.
fn left_by_0_3(edit: impl FnOnce(&mut serde_json::Value)) -> Station {
    let mut s = Station::unanswered();
    s.core.answer_first_run(false).unwrap();
    let mut json: serde_json::Value = serde_json::from_str(&fs::read_to_string(s.settings_file()).unwrap()).unwrap();
    let o = json.as_object_mut().unwrap();
    o.remove("send_heard");
    o.remove("heard_notice");
    edit(&mut json);
    fs::write(s.settings_file(), json.to_string()).unwrap();
    s.reopen();
    s
}

// Promise 1: consent.

#[test]
fn a_new_install_shows_the_box_ticked_and_sends_nothing_before_the_first_screen_is_passed() {
    let mut s = Station::unanswered();
    assert_eq!(s.core.settings().send_heard, None, "not answered");
    let view = s.core.view(T0);
    assert!(view.heard.first_run_ticked, "ticked on the first screen");
    assert!(!view.heard.on, "but nothing is sent before the first screen is passed");
    // Decodes written and datagrams heard before the first screen make nothing.
    append(&s.folder.join("ALL.TXT"), &rx(T0, "CQ Q0AAA FN42"));
    s.poll(T0 + 14);
    s.core.datagram(T0 + 14, &support::decode_at(T0 + 14, -12, "CQ Q0AAA FN42"));
    s.core.tick(T0 + 120);
    assert_eq!(s.core.heard_request(T0 + 120), None);
    assert_eq!(s.outbox().text(), "");
}

#[test]
fn carry_on_with_the_box_ticked_turns_it_on_and_unticked_saves_off() {
    let on = Station::answered(true);
    assert_eq!(on.core.settings().send_heard, Some(true));
    assert!(on.core.view(T0).heard.on);
    assert!(!on.core.view(T0).heard.notice, "no notice for an install that saw the first screen");
    let off = Station::answered(false);
    assert_eq!(off.core.settings().send_heard, Some(false));
    assert!(!off.core.view(T0).heard.on);
}

#[test]
fn stop_sending_on_the_first_screen_turns_it_off_too() {
    let mut s = Station::unanswered();
    s.core.answer_first_run_heard(true, true).unwrap();
    // By the main switch (the owner, 2026-12-13).
    assert_eq!(s.core.settings().take_part, Some(false));
    assert!(!s.core.heard_on() && !s.core.view(T0).heard.on);
}

#[test]
fn off_sends_nothing_and_keeps_nothing() {
    let mut s = Station::answered(false);
    s.poll(T0);
    s.decode_period(T0, "CQ Q0AAA FN42");
    s.decode_period(T0 + 60, "CQ Q0BBB FN42");
    assert_eq!(s.core.heard_request(T0 + 200), None);
    assert_eq!(s.outbox().text(), "");
    let http = Fake::default();
    core::heard_pass(&Mutex::new(s.core), &http, T0 + 300);
    assert!(http.requests().is_empty());
}

#[test]
fn turning_it_off_drops_what_waits_and_sends_nothing_more() {
    let mut s = Station::answered(true);
    s.poll(T0);
    s.decode_period(T0, "CQ Q0AAA FN42");
    assert_ne!(s.outbox().text(), "");
    let off = Settings { send_heard: Some(false), ..s.core.settings().clone() };
    s.core.save_settings(off).unwrap();
    assert_eq!(s.outbox().text(), "", "nothing is kept while it is off");
    s.decode_period(T0 + 60, "CQ Q0BBB FN42");
    assert_eq!(s.core.heard_request(T0 + 200), None);
}

#[test]
fn a_saved_off_survives_an_update_and_a_restart() {
    let mut s = Station::answered(false);
    s.reopen();
    assert_eq!(s.core.settings().send_heard, Some(false));
    assert!(!s.core.view(T0).heard.on);
    assert!(!s.core.view(T0).heard.notice);
    // Turned off later in the window, it stays off too.
    let mut s = Station::answered(true);
    let off = Settings { send_heard: Some(false), ..s.core.settings().clone() };
    s.core.save_settings(off).unwrap();
    s.reopen();
    assert_eq!(s.core.settings().send_heard, Some(false));
}

#[test]
fn an_install_from_before_with_no_saved_value_is_turned_on_and_shown_the_notice_once() {
    let mut s = left_by_0_3(|_| {});
    assert_eq!(s.core.settings().send_heard, Some(true), "turned on (decision 167)");
    let view = s.core.view(T0);
    assert!(view.heard.on);
    assert!(view.heard.notice, "and told so");
    // Kept at once: the next start shows it still due, and OK ends it for good.
    s.reopen();
    assert!(s.core.view(T0).heard.notice);
    s.core.heard_notice_seen().unwrap();
    assert!(!s.core.view(T0).heard.notice);
    s.reopen();
    assert!(!s.core.view(T0).heard.notice);
    assert_eq!(s.core.settings().send_heard, Some(true));
}

#[test]
fn an_install_from_before_that_stopped_sending_outcomes_is_not_turned_on() {
    let s = left_by_0_3(|j| j["send_outcomes"] = false.into());
    assert_eq!(s.core.settings().send_heard, Some(false));
    assert!(!s.core.view(T0).heard.notice);
}

#[test]
fn the_window_cannot_set_the_notice() {
    let mut s = left_by_0_3(|_| {});
    let from_window = Settings { heard_notice: Some(false), ..s.core.settings().clone() };
    s.core.save_settings(from_window).unwrap();
    assert!(s.core.view(T0).heard.notice);
}

// Promise 2: the outbox.

/// A station sending, with one batch waiting.
fn one_waiting() -> Station {
    let mut s = Station::answered(true);
    s.poll(T0);
    s.decode_period(T0, "CQ Q0AAA FN42");
    s
}

#[test]
fn a_decoded_period_goes_in_one_batch_a_minute_to_the_heard_route() {
    let mut s = one_waiting();
    let (url, batch) = s.core.heard_request(T0 + 60).expect("a batch is due");
    assert_eq!(url, "https://osn.example/v0/heard");
    assert_eq!(batch.len(), 1);
    let b: serde_json::Value = serde_json::from_str(&batch[0]).unwrap();
    assert_eq!(b["kind"], "heard");
    assert_eq!(b["call"], "Q0RX");
    assert_eq!(b["me"], "EN52");
    assert_eq!(b["src"], "WSJT-X");
    assert_eq!(b["mode"], "FT8");
    assert_eq!(b["slots"][0]["t"], T0);
    assert_eq!(b["slots"][0]["dec"][0]["msg"], "CQ Q0AAA FN42");
    let body: serde_json::Value = serde_json::from_str(&heard_outbox::body(&batch)).unwrap();
    assert_eq!(body["batches"][0], b, "the line as kept is what is posted");
    s.core.heard_done(T0 + 60, &batch, ok(1));
    // Once a minute: the next period's batch waits for the minute to pass.
    s.decode_period(T0 + 60, "CQ Q0BBB FN42");
    assert_eq!(s.core.heard_request(T0 + 119), None);
    assert!(s.core.heard_request(T0 + 120).is_some());
}

#[test]
fn a_batch_the_server_took_is_never_sent_again() {
    let mut s = one_waiting();
    let (_, batch) = s.core.heard_request(T0 + 60).unwrap();
    s.core.heard_done(T0 + 60, &batch, ok(1));
    assert_eq!(s.outbox().text(), "");
    s.decode_period(T0 + 60, "CQ Q0BBB FN42");
    let (_, next) = s.core.heard_request(T0 + 180).unwrap();
    assert!(!next.contains(&batch[0]));
    s.reopen();
    let again = s.core.heard_request(T0 + 300).map(|(_, b)| b).unwrap_or_default();
    assert!(!again.contains(&batch[0]), "nor after a restart");
    let view = s.core.view(T0 + 300);
    // The decoded period and the three empty ones inferred between it and the one sent.
    assert!(view.heard.panel.iter().any(|(label, n)| label == "Periods waiting to be sent" && *n == 4), "{:?}", view.heard.panel);
}

#[test]
fn what_waits_survives_a_restart_and_is_sent_after_it() {
    let mut s = one_waiting();
    let waiting = s.outbox().text();
    assert_ne!(waiting, "");
    s.reopen();
    let (_, batch) = s.core.heard_request(T0 + 60).expect("still waiting after a restart");
    assert_eq!(batch.join("\n") + "\n", waiting);
}

#[test]
fn no_reply_keeps_the_batch_and_waits_longer_each_time_up_to_fifteen_minutes() {
    let mut s = one_waiting();
    let mut now = T0 + 60;
    let (_, batch) = s.core.heard_request(now).unwrap();
    s.core.heard_done(now, &batch, Err("no route".into()));
    let mut waits = Vec::new();
    for _ in 0..5 {
        // The first moment a request is made again; it too goes unanswered.
        let next = (now + 1..now + 3600).find(|&t| s.core.heard_request(t).is_some()).unwrap();
        s.core.heard_done(next, &batch, Err("no route".into()));
        waits.push(next - now);
        now = next;
    }
    assert_eq!(waits, [120, 240, 480, 900, 900]);
    assert_ne!(s.outbox().text(), "", "the batch is kept");
    let note = s.core.view(now).heard.note;
    assert!(note.starts_with("Decodes not sent: the server could not be reached"), "{note}");
}

#[test]
fn a_429_waits_as_long_as_retry_after_says() {
    let mut s = one_waiting();
    let (_, batch) = s.core.heard_request(T0 + 60).unwrap();
    let body = r#"{"accepted":0,"refused":[{"i":0,"why":"limit: 90 requests an hour from one callsign at one address"}],"why":"limit: 90 requests an hour from one callsign at one address"}"#;
    s.core.heard_done(T0 + 60, &batch, reply(429, body, Some("1500")));
    assert_eq!(s.core.heard_request(T0 + 60 + 1499), None);
    let (_, again) = s.core.heard_request(T0 + 60 + 1500).expect("sent again once the wait is over");
    assert_eq!(again, batch, "the batch the limit held is the one sent again");
}

#[test]
fn a_429_that_took_some_batches_keeps_only_those_the_limit_held() {
    let dir = Dir::new("heard-partial");
    let mut out = HeardOutbox::new(dir.path());
    let lines: Vec<String> = (0..3).map(|i| format!(r#"{{"kind":"heard","band":"{i}0m","slots":[{{"t":{T0},"dec":[]}}]}}"#)).collect();
    fs::write(dir.path().join("heard.jsonl"), lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
    let batch = out.batch();
    assert_eq!(batch, lines);
    let body = r#"{"accepted":1,"refused":[{"i":1,"why":"limit: 4 bands at once from one callsign at one address"},{"i":2,"why":"slots[0].t: more than seven days old"}],"why":"limit: 4 bands at once from one callsign at one address"}"#;
    let _ = out.finish(&batch, reply(429, body, Some("60")));
    assert_eq!(out.text(), format!("{}\n", lines[1]), "taken and invalid ones go; the held one stays");
}

#[test]
fn while_the_server_says_off_nothing_is_lost_and_sending_resumes_when_it_is_back() {
    let mut s = one_waiting();
    let (_, batch) = s.core.heard_request(T0 + 60).unwrap();
    s.core.heard_done(T0 + 60, &batch, reply(503, OFF, None));
    assert_eq!(s.core.view(T0 + 61).heard.note, "The server is not collecting decodes now. They are kept and will be tried again in 2 minutes.");
    assert_eq!(s.core.heard_request(T0 + 61), None, "it stops while the server is off");
    let mut now = T0 + 61;
    for _ in 0..3 {
        now = (now..now + 3600).find(|&t| s.core.heard_request(t).is_some()).unwrap();
        s.core.heard_done(now, &batch, reply(503, OFF, None));
    }
    now = (now..now + 3600).find(|&t| s.core.heard_request(t).is_some()).unwrap();
    s.core.heard_done(now, &batch, ok(1));
    assert_eq!(s.outbox().text(), "");
    assert_eq!(s.core.view(now).heard.note, "");
    // Back to once a minute.
    let t = now / 15 * 15 + 15;
    s.decode_period(t, "CQ Q0BBB FN42");
    assert!(s.core.heard_request(t + 60).is_some());
}

#[test]
fn batches_older_than_the_server_takes_are_dropped_and_counted() {
    let mut s = one_waiting();
    let late = T0 + osn_outcome::heard::OLDEST_S;
    assert_eq!(s.core.heard_request(late), None, "a batch the server would refuse for its age is not sent");
    assert_eq!(s.outbox().text(), "");
    let view = s.core.view(late);
    assert!(view.heard.panel.iter().any(|(label, n)| label == "Batches dropped unsent: too old, too many, or damaged" && *n == 1), "{:?}", view.heard.panel);
}

#[test]
fn a_batch_refused_as_invalid_is_removed_and_counted() {
    let mut s = one_waiting();
    let (_, batch) = s.core.heard_request(T0 + 60).unwrap();
    s.core.heard_done(T0 + 60, &batch, reply(200, r#"{"accepted":0,"refused":[{"i":0,"why":"dial: 1 Hz is not in 20m"}]}"#, None));
    assert_eq!(s.outbox().text(), "");
    let view = s.core.view(T0 + 61);
    assert!(view.heard.panel.iter().any(|(label, n)| label == "Batches the server refused" && *n == 1), "{:?}", view.heard.panel);
}

#[test]
fn one_request_holds_at_most_fifteen_batches() {
    let dir = Dir::new("heard-many");
    let out = HeardOutbox::new(dir.path());
    let lines: String = (0..20).map(|i| format!(r#"{{"kind":"heard","n":{i},"slots":[{{"t":{T0},"dec":[]}}]}}"#) + "\n").collect();
    fs::write(dir.path().join("heard.jsonl"), lines).unwrap();
    assert_eq!(out.batch().len(), 15);
}

#[test]
fn heard_pass_posts_the_batches_and_settles_them() {
    let s = one_waiting();
    let outbox = s.outbox();
    let core = Mutex::new(s.core);
    let http = Fake::default().body(200, r#"{"accepted":1,"refused":[]}"#);
    core::heard_pass(&core, &http, T0 + 60);
    let sent = http.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "https://osn.example/v0/heard");
    assert!(sent[0].1.starts_with(r#"{"batches":[{"v":1,"kind":"heard""#), "{}", sent[0].1);
    assert_eq!(outbox.text(), "");
    let panel = core.lock().unwrap().view(T0 + 61).heard.panel;
    assert!(panel.iter().any(|(label, n)| label == "Periods sent" && *n == 1), "{panel:?}");
    assert!(panel.iter().any(|(label, n)| label == "Messages sent" && *n == 1), "{panel:?}");
}

// Promise 3: no port of its own.

#[test]
fn sending_decodes_opens_no_socket_and_changes_nothing_about_what_is_listened_to() {
    for wsjtx in [None, Some(("127.0.0.1".to_string(), 2237)), Some(("224.0.0.73".to_string(), 2237))] {
        let mut on = Station::answered(true);
        let mut off = Station::answered(false);
        for s in [&mut on, &mut off] {
            s.core.senders(vec![]);
            s.core.wsjtx_udp(wsjtx.clone());
        }
        assert_eq!(on.core.listen_on(), off.core.listen_on(), "{wsjtx:?}");
    }
    // By default, from the files alone, with no socket at all.
    let mut s = one_waiting();
    assert_eq!(s.core.listen_on(), None);
    assert!(s.core.heard_request(T0 + 60).is_some());
}

/// Only the listener opens a socket, and only it joins or binds anything: nothing on the
/// `heard` path has a socket of its own.
#[test]
fn nothing_on_the_heard_path_opens_a_socket() {
    let sources = [
        ("src/core.rs", include_str!("../src/core.rs")),
        ("src/heard_outbox.rs", include_str!("../src/heard_outbox.rs")),
        ("src/heard_words.rs", include_str!("../src/heard_words.rs")),
        ("src/shell.rs", include_str!("../src/shell.rs")),
        ("crates/osn-wsjtx/src/heard.rs", include_str!("../../../crates/osn-wsjtx/src/heard.rs")),
        ("crates/osn-outcome/src/heard.rs", include_str!("../../../crates/osn-outcome/src/heard.rs")),
    ];
    for (name, text) in sources {
        for word in ["UdpSocket", "TcpListener", "TcpStream", "socket2", "join_multicast", ".bind("] {
            assert!(!text.contains(word), "{name} holds {word}");
        }
    }
}

// Review fixes.

fn waiting_in(view: &core::View) -> u64 {
    view.heard.panel.iter().find(|(label, _)| label == "Periods waiting to be sent").map(|(_, n)| *n).expect("the waiting count is shown")
}

/// The window asks for the view every two seconds, under the Core's lock: the count of
/// periods waiting is kept in memory, not read from the file each time. Read once on open.
#[test]
fn the_view_does_not_read_the_waiting_file() {
    let mut s = one_waiting();
    let waiting = waiting_in(&s.core.view(T0 + 1));
    assert!(waiting > 0);
    // Changed behind its back: the view goes on showing what the program itself kept.
    let line = s.outbox().text();
    fs::write(s.dir.join("data").join("heard.jsonl"), line.repeat(3)).unwrap();
    assert_eq!(waiting_in(&s.core.view(T0 + 2)), waiting);
    // Opened again, it counts the file once.
    s.reopen();
    assert_eq!(waiting_in(&s.core.view(T0 + 3)), waiting * 3);
    // And keeps the count as batches are settled.
    let (_, batch) = s.core.heard_request(T0 + 60).unwrap();
    s.core.heard_done(T0 + 60, &batch, ok(3));
    assert_eq!(waiting_in(&s.core.view(T0 + 61)), 0);
}

/// "Off" pressed after the batch was taken for sending but before it went: it does not go,
/// nor after "on" is pressed again, since turning it off dropped it.
#[test]
fn off_pressed_between_taking_a_batch_and_posting_it_sends_nothing() {
    for back_on in [false, true] {
        let s = one_waiting();
        let core = Mutex::new(s.core);
        let request = core.lock().unwrap().heard_request(T0 + 60).expect("a batch is due");
        let off = Settings { send_heard: Some(false), ..core.lock().unwrap().settings().clone() };
        core.lock().unwrap().save_settings(off).unwrap();
        if back_on {
            let on = Settings { send_heard: Some(true), ..core.lock().unwrap().settings().clone() };
            core.lock().unwrap().save_settings(on).unwrap();
        }
        let http = Fake::default().body(200, r#"{"accepted":1,"refused":[]}"#);
        core::heard_send(&core, &http, T0 + 60, request);
        assert_eq!(http.requests().len(), 0, "back on: {back_on}");
    }
}

/// A damaged line in the file (a crash part-way through a write, a disk error) never spoils
/// a request: it is left out, removed and counted, and the batches around it go.
#[test]
fn a_damaged_line_in_the_waiting_file_is_dropped_and_counted_and_spoils_nothing() {
    let mut s = one_waiting();
    let good = s.outbox().text();
    let file = s.dir.join("data").join("heard.jsonl");
    // A good line, a damaged one, and a write cut off part-way, with no end of line.
    fs::write(&file, format!("{good}{{\"v\":1,\"kind\":\"heard\",\"sl\n{{\"v\":1,\"ki")).unwrap();
    s.reopen();
    // A new batch written after the cut-off one is whole.
    s.poll(T0 + 60);
    s.decode_period(T0 + 60, "CQ Q0BBB FN42");
    let (_, batch) = s.core.heard_request(T0 + 120).expect("the good batches are due");
    assert_eq!(batch.len(), 2, "{batch:?}");
    let body: serde_json::Value = serde_json::from_str(&heard_outbox::body(&batch)).expect("the request is valid JSON");
    assert_eq!(body["batches"][0]["slots"][0]["dec"][0]["msg"], "CQ Q0AAA FN42");
    assert_eq!(body["batches"][1]["slots"].as_array().unwrap().iter().filter(|s| s["dec"][0]["msg"] == "CQ Q0BBB FN42").count(), 1);
    assert!(!s.outbox().text().contains("\"sl\n"), "the damaged lines are removed");
    assert_eq!(s.outbox().text().lines().count(), 2);
    let view = s.core.view(T0 + 121);
    assert!(view.heard.panel.iter().any(|(label, n)| label == "Batches dropped unsent: too old, too many, or damaged" && *n == 2), "{:?}", view.heard.panel);
}

/// The one-time notice says the program sends what the radio decodes: not while it is off.
#[test]
fn the_notice_is_not_shown_while_sending_decodes_is_off() {
    let mut s = left_by_0_3(|_| {});
    assert!(s.core.view(T0).heard.notice);
    let off = Settings { send_heard: Some(false), ..s.core.settings().clone() };
    s.core.save_settings(off).unwrap();
    assert!(!s.core.view(T0).heard.notice);
}

/// At most 2,000 batches wait; past that the oldest go, and are counted.
#[test]
fn at_most_two_thousand_batches_wait_and_the_oldest_go() {
    let dir = Dir::new("heard-cap");
    let lines: String = (0..2_005).map(|i| format!(r#"{{"kind":"heard","n":{i},"slots":[{{"t":{T0},"dec":[]}}]}}"#) + "\n").collect();
    fs::write(dir.path().join("heard.jsonl"), lines).unwrap();
    let mut out = HeardOutbox::new(dir.path());
    assert_eq!(out.trim(T0).unwrap(), 5);
    let text = out.text();
    assert_eq!(text.lines().count(), heard_outbox::MAX_BATCHES);
    assert!(text.starts_with(r#"{"kind":"heard","n":5,"#), "the oldest five went");
    assert!(text.lines().last().unwrap().contains(r#""n":2004,"#), "the newest stay");
}

/// A request stays under 60 KB: batches past that wait for the next one. A single batch over
/// it is sent alone.
#[test]
fn a_request_is_split_to_stay_under_sixty_kilobytes() {
    let dir = Dir::new("heard-size");
    let pad = "x".repeat(25_000);
    let line = |i: usize, pad: &str| format!(r#"{{"kind":"heard","n":{i},"pad":"{pad}","slots":[{{"t":{T0},"dec":[]}}]}}"#);
    let lines: Vec<String> = (0..3).map(|i| line(i, &pad)).collect();
    fs::write(dir.path().join("heard.jsonl"), lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
    let out = HeardOutbox::new(dir.path());
    let batch = out.batch();
    assert_eq!(batch, lines[..2]);
    assert!(heard_outbox::body(&batch).len() < heard_outbox::MAX_BODY);
    // One batch over the size on its own.
    let big = line(9, &"x".repeat(70_000));
    fs::write(dir.path().join("heard.jsonl"), format!("{big}\n{}\n", lines[0])).unwrap();
    assert_eq!(HeardOutbox::new(dir.path()).batch(), [big]);
}

fn tx_line(t: u64, df: u32, message: &str) -> String {
    format!("{}    14.074 Tx FT8      0  0.0 {df:>4} {message}\n", stamp(t))
}

/// The transmitting slots waiting to be sent, as JSON.
fn waiting_tx(s: &Station) -> Vec<serde_json::Value> {
    s.outbox().text().lines().flat_map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["slots"].as_array().unwrap().clone()).filter(|s| s["tx"] == true).collect()
}

/// A transmission at `t`, read from ALL.TXT and settled into a batch.
fn transmit(s: &mut Station, t: u64, message: &str) {
    append(&s.folder.join("ALL.TXT"), &tx_line(t, 1712, message));
    s.poll(t + 14);
    s.core.tick(t + 60);
}

// Decision 202 (rev 54) with decision 212's answer 3: with "Send contact outcomes" on, my
// transmitting slot carries the message (its locator cut to four characters, decision 210),
// its audio offset, and the power I typed, marked typed.
#[test]
fn with_outcomes_on_my_transmitting_slot_carries_what_was_sent() {
    let mut s = Station::answered(true);
    let power = Settings { power_w: Some(40.0), ..s.core.settings().clone() };
    s.core.save_settings(power).unwrap();
    s.poll(T0);
    transmit(&mut s, T0 + 15, "Q0BBB Q0RX JO22OI");
    assert_eq!(waiting_tx(&s), vec![serde_json::json!({"t":T0 + 15,"tx":true,"msg":"Q0BBB Q0RX JO22","df":1712,"powerW":40.0,"powerSrc":"typed"})]);
}

#[test]
fn with_no_power_typed_none_is_sent() {
    let mut s = Station::answered(true);
    s.poll(T0);
    transmit(&mut s, T0 + 15, "Q0BBB Q0RX EN52");
    assert_eq!(waiting_tx(&s), vec![serde_json::json!({"t":T0 + 15,"tx":true,"msg":"Q0BBB Q0RX EN52","df":1712})]);
}

#[test]
fn with_outcomes_off_my_transmitting_slot_is_only_marked_as_0_4_0_sent_it() {
    let mut s = Station::answered(true);
    let off = Settings { send_outcomes: false, power_w: Some(40.0), ..s.core.settings().clone() };
    s.core.save_settings(off).unwrap();
    s.poll(T0);
    transmit(&mut s, T0 + 15, "Q0BBB Q0RX EN52");
    assert_eq!(waiting_tx(&s), vec![serde_json::json!({"t":T0 + 15,"tx":true})]);
}

#[test]
fn turning_outcomes_off_takes_what_was_sent_out_of_what_waits() {
    let mut s = Station::answered(true);
    s.poll(T0);
    append(&s.folder.join("ALL.TXT"), &rx(T0, "CQ Q0AAA FN42"));
    transmit(&mut s, T0 + 15, "Q0BBB Q0RX EN52");
    let (_, taken) = s.core.heard_request(T0 + 120).expect("a batch is due");
    let off = Settings { send_outcomes: false, ..s.core.settings().clone() };
    s.core.save_settings(off).unwrap();
    assert_eq!(waiting_tx(&s), vec![serde_json::json!({"t":T0 + 15,"tx":true})]);
    assert!(s.outbox().text().contains("CQ Q0AAA FN42"), "the decodes still wait");
    assert!(!s.core.heard_may_send(), "a batch taken before is not posted: {taken:?}");
}

// The consent moment holds for what UDP shows too (owner, 2026-12-20: "Drop them, as the rule
// says"). While the files are what is read, a slot that a Status or a Decode places before
// `files_from` is dropped like a line stamped before it; at or after it, nothing changes.

/// Eight minutes from `start` of WSJT-X writing a decode a minute to ALL.TXT and sending UDP:
/// the Decode of it, my transmission in the second slot, and a Status decoding the third.
/// Ticked every second.
fn minutes_beside_udp(s: &mut Station, start: u64) {
    for now in start..start + 8 * 60 {
        let slot = now - now % 60;
        match now % 60 {
            0 => append(&s.folder.join("ALL.TXT"), &rx(slot, "CQ Q0AAA FN42")),
            14 => s.core.datagram(now, &support::wsjtx::decode((slot % 86_400) as u32, -12, "CQ Q0AAA FN42")),
            16 => s.core.datagram(now, &support::tx("Q0BBB Q0RX EN52", true)),
            48 => s.core.datagram(now, &support::wsjtx::status(support::wsjtx::StatusFields { decoding: true, ..Default::default() })),
            _ => {}
        }
        if now % 15 == 1 {
            s.poll(now);
        }
        s.core.tick(now);
    }
}

/// The slots waiting to be sent, as JSON.
fn waiting_slots(s: &Station) -> Vec<serde_json::Value> {
    s.outbox().text().lines().flat_map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["slots"].as_array().unwrap().clone()).collect()
}

#[test]
fn with_the_clock_behind_the_moment_no_slot_from_udp_is_queued_and_nothing_is_sent() {
    let mut s = Station::answered(true);
    s.poll(T0 + 3_600);
    assert_eq!(s.core.settings().files_from, Some(T0 + 3_600));
    // The clock goes back an hour: ALL.TXT grows, every line below the moment.
    minutes_beside_udp(&mut s, T0);
    assert!(s.core.view(T0 + 8 * 60).not_reading, "the clock message is shown");
    assert_eq!(waiting_slots(&s), Vec::<serde_json::Value>::new(), "no transmitted or listened slot below the moment");
    assert_eq!(s.outbox().text(), "", "nothing at all waits in heard.jsonl");
    assert_eq!(osn_companion::outbox::Outbox::new(&s.dir.join("data")).text(), "", "and no outcome waits");
    assert!(s.core.heard_request(T0 + 8 * 60).is_none(), "nothing is sent");
}

#[test]
fn slots_from_udp_at_or_after_the_moment_are_queued_as_before() {
    let mut s = Station::answered(true);
    s.poll(T0);
    assert_eq!(s.core.settings().files_from, Some(T0));
    minutes_beside_udp(&mut s, T0);
    let slots = waiting_slots(&s);
    assert!(!s.core.view(T0 + 8 * 60).not_reading);
    assert!(slots.iter().any(|x| x["t"] == T0 + 15 && x["tx"] == true), "the transmitted slot at the moment's minute: {slots:?}");
    assert!(slots.iter().any(|x| x["t"] == T0 + 30 && x["tx"].is_null() && x.get("dec").is_some()), "the listened slot: {slots:?}");
    assert!(slots.iter().any(|x| x["t"] == T0), "the decoded slot at the moment itself: {slots:?}");
}

#[test]
fn at_the_edge_of_the_moment_a_slot_from_udp_below_it_is_dropped_and_one_at_it_kept() {
    let mut s = Station::answered(true);
    s.poll(T0 + 30);
    assert_eq!(s.core.settings().files_from, Some(T0 + 30));
    minutes_beside_udp(&mut s, T0);
    let slots = waiting_slots(&s);
    assert!(!slots.iter().any(|x| x["t"].as_u64() < Some(T0 + 30)), "nothing below the moment: {slots:?}");
    assert!(slots.iter().any(|x| x["t"] == T0 + 30 && x.get("dec").is_some()), "the listened slot at the moment: {slots:?}");
    assert!(slots.iter().any(|x| x["t"] == T0 + 75 && x["tx"] == true), "the next transmission: {slots:?}");
}

#[test]
fn reading_udp_alone_the_moment_holds_no_slot_back_as_before() {
    let mut s = Station::answered(true);
    s.poll(T0 + 3_600);
    // No line of ALL.TXT is ever read: UDP is the source, and its station is the Status's.
    for now in T0..T0 + 120 {
        if now % 60 == 16 {
            s.core.datagram(now, &support::tx("Q0BBB W9XYZ EN52", true));
        }
        s.core.tick(now);
    }
    let slots = waiting_slots(&s);
    assert!(slots.iter().any(|x| x["t"] == T0 + 15 && x["tx"] == true), "{slots:?}");
}

/// However long the server asks to wait, it is a day at most, and nothing overflows.
#[test]
fn a_huge_retry_after_is_a_day_at_most() {
    for asked in ["86401", "18446744073709551615"] {
        let mut s = one_waiting();
        let (_, batch) = s.core.heard_request(T0 + 60).unwrap();
        s.core.heard_done(T0 + 60, &batch, reply(429, r#"{"why":"wait"}"#, Some(asked)));
        assert_eq!(s.core.heard_request(T0 + 60 + 86_399), None, "{asked}");
        assert!(s.core.heard_request(T0 + 60 + 86_400).is_some(), "{asked}");
    }
}
