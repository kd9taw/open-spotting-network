//! The history upload (decisions 165 and 167 e): the ALL.TXT files WSJT-X or JTDX kept,
//! converted on this computer into one gzipped part of `heard` batches per callsign and UTC
//! day, and sent one request every two seconds, only after the operator presses the button.

mod support;

use std::cell::Cell;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use osn_companion::core::{self, Core};
use osn_companion::files::{Program, Reader};
use osn_companion::history;
use osn_companion::history_words as words;
use osn_companion::http::Reply;
use osn_companion::live_sent::LiveSent;
use osn_companion::settings::{install_key, Settings};
use osn_wsjtx::ProgramSettings;
use support::{Dir, Fake, T0};

const DAY: u64 = 86_400;
/// Midnight of the first day of history, 30 days before T0.
const D1: u64 = (T0 / DAY - 30) * DAY;

/// `yyMMdd_hhmmss`, as WSJT-X stamps a line of ALL.TXT.
fn stamp(t: u64) -> String {
    let days = (t / DAY) as i64;
    let s = t % DAY;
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

fn rx(t: u64, message: &str) -> String {
    format!("{}    14.074 Rx FT8    -12  0.1 1234 {message}\n", stamp(t))
}

fn tx(t: u64, message: &str) -> String {
    format!("{}    14.074 Tx FT8      0  0.0 1500 {message}\n", stamp(t))
}

fn append(path: &Path, text: &str) {
    OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
}

fn ok(result: &str) -> Result<Reply, String> {
    Ok(Reply { status: 200, body: format!(r#"{{"result":"{result}"}}"#), retry_after: None })
}

fn gunzip(gz: &[u8]) -> String {
    let mut text = String::new();
    flate2::read::GzDecoder::new(gz).read_to_string(&mut text).unwrap();
    text
}

/// Three days of history under today's callsign, one with a transmission, and a day under an
/// earlier callsign.
fn history_file(folder: &Path) {
    let mut text = String::new();
    text += &rx(D1 + 3600, "CQ Q0XYZ FN42");
    text += &tx(D1 + 3615, "Q0XYZ Q0RX EN52");
    text += &rx(D1 + 3630, "Q0RX Q0XYZ -05");
    text += &rx(D1 + DAY + 7200, "CQ Q0BBB JO22");
    text += &rx(D1 + 2 * DAY + 600, "CQ Q0CCC FN31");
    text += &tx(D1 + 2 * DAY + 615, "Q0CCC Q0OLD EM12");
    append(&folder.join("ALL.TXT"), &text);
}

struct Station {
    _dir: Dir,
    dir: PathBuf,
    core: Mutex<Core>,
    folder: PathBuf,
}

impl Station {
    /// As `unlocated`, with the locator of the days that show none confirmed already.
    fn new() -> Station {
        let mut s = Station::unlocated();
        let grids: serde_json::Map<_, _> = (0..10).map(|d| (format!("Q0RX/{}", history::date(D1 / DAY + d)), "EN52".into())).collect();
        fs::create_dir_all(s.dir.join("data")).unwrap();
        fs::write(s.dir.join("data").join("history.json"), serde_json::json!({ "grids": grids }).to_string()).unwrap();
        s.reopen();
        s
    }

    /// Passed the first screen, both switches on, with WSJT-X's folder holding history.
    fn unlocated() -> Station {
        let dir = Dir::new("history");
        let path = dir.path().to_path_buf();
        let folder = path.join("WSJT-X");
        fs::create_dir_all(&folder).unwrap();
        history_file(&folder);
        let s = Station { _dir: dir, dir: path.clone(), core: Mutex::new(Core::open(&path.join("config"), &path.join("data")).unwrap()), folder };
        s.setup();
        s.core().answer_first_run_heard(false, true).unwrap();
        s
    }

    fn setup(&self) {
        let mut core = self.core();
        let settings = Settings { server: "https://api.openspotting.org".into(), ..core.settings().clone() };
        core.save_settings(settings).unwrap();
        core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("Q0RX".into()), my_grid: Some("EN52wa".into()), ..Default::default() }));
    }

    fn core(&self) -> std::sync::MutexGuard<'_, Core> {
        self.core.lock().unwrap()
    }

    /// The program opened again on the same folders.
    fn reopen(&mut self) {
        self.core = Mutex::new(Core::open(&self.dir.join("config"), &self.dir.join("data")).unwrap());
        self.setup();
    }

    fn found(&self) -> Vec<(Program, PathBuf)> {
        vec![(Program::Wsjtx, self.folder.clone())]
    }

    /// One pass of the history thread, waiting only in `waits`.
    fn pass(&self, http: &Fake, waits: &mut Vec<u64>) {
        let found = || self.found();
        core::history_pass(&self.core, http, T0, &found, &mut |s| waits.push(s));
    }

    fn set(&self, edit: impl FnOnce(&mut Settings)) {
        let mut core = self.core();
        let mut s = core.settings().clone();
        edit(&mut s);
        core.save_settings(s).unwrap();
    }

    fn view(&self) -> osn_companion::core::HistoryView {
        self.core().view(T0).history
    }
}

/// The days each request carried, as (url, day of its first slot).
fn requests(http: &Fake) -> Vec<(String, Vec<serde_json::Value>)> {
    http.gz_requests().into_iter().map(|(url, gz)| (url, gunzip(&gz).lines().map(|l| serde_json::from_str(l).unwrap()).collect())).collect()
}

fn day_of(lines: &[serde_json::Value]) -> u64 {
    lines[0]["slots"][0]["t"].as_u64().unwrap() / DAY
}

// Promise 1: nothing is read or sent until the button is pressed.
#[test]
fn nothing_is_read_or_sent_until_the_button_is_pressed() {
    let s = Station::new();
    let http = Fake::default();
    let looked = Cell::new(false);
    let found = || {
        looked.set(true);
        s.found()
    };
    for t in 0..5 {
        core::history_pass(&s.core, &http, T0 + t, &found, &mut |_| {});
    }
    assert!(!looked.get(), "the files were looked for before the button was pressed");
    assert!(http.requests().is_empty() && http.gz_requests().is_empty());
    assert_eq!(s.view().phase, "idle");
}

#[test]
fn the_button_cannot_be_pressed_before_the_first_screen_is_passed() {
    let dir = Dir::new("history-first");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    assert!(!core.view(T0).history.available);
    assert_eq!(core.history_press(), Err(words::UNAVAILABLE.to_string()));
}

// Promise 2: with either switch off the button cannot be used, and turning one off pauses a run.
#[test]
fn either_switch_off_and_the_button_cannot_be_used() {
    for off in [|s: &mut Settings| s.take_part = Some(false), |s: &mut Settings| s.send_heard = Some(false)] {
        let s = Station::new();
        s.set(off);
        assert!(!s.view().available);
        assert_eq!(s.core().history_press(), Err(words::UNAVAILABLE.to_string()));
        let http = Fake::default();
        s.pass(&http, &mut Vec::new());
        assert!(http.gz_requests().is_empty());
    }
}

#[test]
fn turning_a_switch_off_mid_run_sends_nothing_more_and_pauses_until_pressed_again() {
    for off in [|s: &mut Settings| s.take_part = Some(false), |s: &mut Settings| s.send_heard = Some(false)] {
        let s = Station::new();
        let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
        s.core().history_press().unwrap();
        let found = || s.found();
        // Switched off during the wait before the second request.
        core::history_pass(&s.core, &http, T0, &found, &mut |_| s.set(off));
        assert_eq!(http.gz_requests().len(), 1);
        assert_eq!((s.view().phase.as_str(), s.view().note.as_str()), ("paused", words::NOTE_SWITCHED_OFF));
        // On again: still paused, nothing sent, until the button is pressed.
        s.set(|x| {
            x.take_part = Some(true);
            x.send_heard = Some(true);
        });
        s.pass(&http, &mut Vec::new());
        assert_eq!(http.gz_requests().len(), 1);
        assert_eq!(s.view().phase, "paused");
    }
}

#[test]
fn pause_stops_the_run_before_the_next_request() {
    let s = Station::new();
    let http = Fake::default().body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    let found = || s.found();
    core::history_pass(&s.core, &http, T0, &found, &mut |_| s.core().history_pause());
    assert_eq!(http.gz_requests().len(), 1);
    assert_eq!(s.view().phase, "paused");
}

// Promise 3: one deterministic gzipped part per UTC day, one request every two seconds.
#[test]
fn each_request_is_one_gzipped_utc_day_two_seconds_apart_and_the_same_files_make_the_same_bytes() {
    let run = || {
        let s = Station::new();
        let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
        s.core().history_press().unwrap();
        let mut waits = Vec::new();
        s.pass(&http, &mut waits);
        (http.gz_requests(), waits, s.view())
    };
    let (a, waits, view) = run();
    let (b, ..) = run();
    assert_eq!(a, b, "the same files made different parts");
    assert_eq!(a.len(), 2, "two days under today's callsign; the earlier callsign's day is skipped");
    assert_eq!(waits, vec![history::PACE_S]);
    assert_eq!(history::PACE_S, 2);
    for (url, gz) in &a {
        assert_eq!(url, "https://api.openspotting.org/v0/heard/history?part=1&of=1&fmt=2");
        assert_eq!(&gz[..2], &[0x1f, 0x8b], "gzip");
        assert!(gz.len() <= history::MAX_PART_GZ);
    }
    let days: Vec<u64> = requests_of(&a).iter().map(|l| day_of(l)).collect();
    assert_eq!(days, vec![D1 / DAY, D1 / DAY + 1]);
    for lines in requests_of(&a) {
        assert!(lines.iter().flat_map(|l| l["slots"].as_array().unwrap()).all(|s| s["t"].as_u64().unwrap() / DAY == day_of(&lines)));
    }
    assert_eq!(view.phase, "done");
}

fn requests_of(raw: &[(String, Vec<u8>)]) -> Vec<Vec<serde_json::Value>> {
    raw.iter().map(|(_, gz)| gunzip(gz).lines().map(|l| serde_json::from_str(l).unwrap()).collect()).collect()
}

#[test]
fn a_day_too_large_for_one_part_is_split_by_the_stated_rule() {
    // Many batches, in order; a cap that one part cannot meet.
    let lines: Vec<String> = (0..400).map(|i| format!(r#"{{"v":1,"n":{i},"pad":"{}"}}"#, "x".repeat(i % 37))).collect();
    let whole = history::pack(&lines, usize::MAX).unwrap();
    assert_eq!(whole.len(), 1);
    let cap = whole[0].gz.len() / 3;
    let pieces = history::pack(&lines, cap).unwrap();
    assert!(pieces.len() >= 3, "{}", pieces.len());
    assert!(pieces.iter().all(|p| p.gz.len() <= cap));
    // In order, contiguous, nothing lost or repeated; numbered 1 to n of n.
    let back: Vec<String> = pieces.iter().flat_map(|p| gunzip(&p.gz).lines().map(str::to_string).collect::<Vec<_>>()).collect();
    assert_eq!(back, lines);
    assert_eq!(pieces.iter().map(|p| (p.part, p.of)).collect::<Vec<_>>(), (1..=pieces.len() as u32).map(|k| (k, pieces.len() as u32)).collect::<Vec<_>>());
    // The rule: the fewest equal runs of batches whose every part fits.
    let fewer = history::pack(&lines, cap);
    assert_eq!(fewer.unwrap(), pieces, "deterministic");
    // A single batch that cannot fit is not sent.
    assert!(history::pack(&lines[..1], 10).is_none());
}

// Promise 4: the ledger resumes after a restart, no day sent twice; "have it" counts as done.
#[test]
fn the_ledger_resumes_after_a_restart_and_no_day_is_sent_twice() {
    let mut s = Station::new();
    let http = Fake::default().body(200, r#"{"result":"stored"}"#).unreachable();
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert_eq!(s.view().phase, "paused");
    let first = requests(&http);
    assert_eq!(first.len(), 2);

    s.reopen();
    // Opened again, it does not run by itself.
    let http = Fake::default().body(200, r#"{"result":"have it"}"#);
    s.pass(&http, &mut Vec::new());
    assert!(http.gz_requests().is_empty());
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let second = requests(&http);
    assert_eq!(second.len(), 1, "only the day not taken");
    assert_eq!(day_of(&second[0].1), day_of(&first[1].1));
    assert_eq!(s.view().phase, "done");

    // Pressed again with nothing new: nothing is sent.
    let http = Fake::default();
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert!(http.gz_requests().is_empty());
}

// Promise 5: history stops where live heard began.
#[test]
fn history_stops_where_live_heard_began() {
    let s = Station::new();
    // Live sending begins: its reader is made once a new line of ALL.TXT is read.
    let live = D1 + DAY + 3600;
    let mut reader = Reader::new(&s.dir.join("data"));
    s.core().poll_files(&mut reader, live, &s.found());
    append(&s.folder.join("ALL.TXT"), &rx(live, "CQ Q0LIV FN42"));
    s.core().poll_files(&mut reader, live + 14, &s.found());
    s.core().tick(live + 60);
    let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let sent = requests(&http);
    let slots: Vec<u64> = sent.iter().flat_map(|(_, l)| l.iter().flat_map(|b| b["slots"].as_array().unwrap().iter().map(|x| x["t"].as_u64().unwrap()))).collect();
    assert!(!slots.is_empty());
    assert!(slots.iter().all(|&t| t < live - 60), "{slots:?}");
    assert_eq!(sent.len(), 1, "the day after live began is not sent");
    // Live's lines are not used, and not counted as unreadable either: only lines after now are.
    assert_eq!(s.view().unreadable, 0);
}

// Promise 6: other-callsign days skipped unless ticked; days with no transmission marked.
#[test]
fn days_under_another_callsign_are_listed_skipped_and_sent_once_ticked() {
    let s = Station::new();
    let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let calls: Vec<String> = requests(&http).iter().flat_map(|(_, l)| l.iter().map(|b| b["call"].as_str().unwrap().to_string())).collect();
    assert!(calls.iter().all(|c| c == "Q0RX"), "{calls:?}");
    let groups = s.view().groups;
    assert_eq!(groups.len(), 1);
    assert_eq!((groups[0].group.as_str(), groups[0].ticked), ("Q0OLD", false));
    assert_eq!(groups[0].label, words::group("Q0OLD", 1, &history::date(D1 / DAY + 2), &history::date(D1 / DAY + 2)));

    s.core().history_tick("Q0OLD", true).unwrap();
    let http = Fake::default().body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let sent = requests(&http);
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].1[0]["call"].as_str(), sent[0].1[0]["me"].as_str()), (Some("Q0OLD"), Some("EM12")));
    assert!(s.view().groups[0].ticked);
}

#[test]
fn a_day_with_no_transmission_goes_with_todays_settings_and_is_marked() {
    let s = Station::new();
    let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let sent = requests(&http);
    let (with_tx, without) = (&sent[0].1[0], &sent[1].1[0]);
    assert_eq!((with_tx["me"].as_str(), with_tx.get("settings")), (Some("EN52"), None));
    assert_eq!((without["call"].as_str(), without["me"].as_str(), without["settings"].as_bool()), (Some("Q0RX"), Some("EN52"), Some(true)));
}

// Promise 8: malformed lines are skipped and counted, never guessed.
#[test]
fn malformed_lines_are_skipped_and_counted() {
    let s = Station::new();
    append(&s.folder.join("ALL.TXT"), &format!("{}    14.074 Rx FT8    -1x  0.1 1234 CQ Q0BAD FN42\n", stamp(D1 + 3645)));
    append(&s.folder.join("ALL.TXT"), "garbage line\n");
    let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let all: String = http.gz_requests().iter().map(|(_, gz)| gunzip(gz)).collect();
    assert!(!all.contains("Q0BAD"));
    assert_eq!(s.view().unreadable, 2);
}

// Promise 9: the raw file text is never in any request, only heard batches.
#[test]
fn no_request_carries_the_files_text_only_heard_batches() {
    let s = Station::new();
    // With "Send contact outcomes" off; on, the messages are sent (decisions 202 and 212).
    s.set(|s| s.send_outcomes = false);
    let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let raw = fs::read_to_string(s.folder.join("ALL.TXT")).unwrap();
    assert!(http.requests().is_empty(), "only the history route was used");
    for (_, gz) in http.gz_requests() {
        let text = gunzip(&gz);
        for line in raw.lines() {
            assert!(!text.contains(line), "a raw line was sent: {line}");
            assert!(!text.contains(&line[..13]), "a raw stamp was sent: {line}");
        }
        // The text of my own transmissions is not sent while outcomes are off.
        assert!(!text.contains("Q0XYZ Q0RX EN52") && !text.contains("Q0CCC Q0OLD EM12"));
        for l in text.lines() {
            let v: serde_json::Value = serde_json::from_str(l).unwrap();
            assert_eq!((v["kind"].as_str(), v["hist"].as_bool()), (Some("heard"), Some(true)));
        }
    }
}

#[test]
fn a_server_refusal_other_than_for_the_part_pauses_with_its_reason() {
    for (status, body) in [(503, r#"{"why":"heard: not being collected now; keep the batches and send them later"}"#), (429, r#"{"why":"limit: 2000 history parts a day for one callsign"}"#), (403, r#"{"why":"limit: 2 GB"}"#)] {
        let s = Station::new();
        let http = Fake::default().body(status, body);
        s.core().history_press().unwrap();
        s.pass(&http, &mut Vec::new());
        assert_eq!(http.gz_requests().len(), 1);
        let v = s.view();
        assert_eq!(v.phase, "paused");
        assert!(v.note.contains(&format!("{status}")), "{}", v.note);
    }
}

/// "Another part of this day is being stored" (another program or computer sending the same
/// day): the run pauses with the reason, and the part is not noted as answered, so it goes again.
#[test]
fn a_day_busy_on_the_server_pauses_and_is_sent_again_when_pressed() {
    let s = Station::new();
    let why = "heard: another part of this callsign's day is being stored; send again in a few seconds";
    let http = Fake::default().body(503, &format!(r#"{{"why":"{why}"}}"#));
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let busy = http.gz_requests();
    assert_eq!(busy.len(), 1);
    let v = s.view();
    assert_eq!(v.phase, "paused");
    assert!(v.note.contains(why), "{}", v.note);

    let http = Fake::default().body(200, r#"{"result":"stored"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let again = http.gz_requests();
    assert_eq!(again.len(), 2);
    assert_eq!(again[0], busy[0], "the same part, sent again");
    assert_eq!(s.view().phase, "done");
}

#[test]
fn a_part_refused_for_what_it_holds_is_counted_and_not_sent_again() {
    let s = Station::new();
    let http = Fake::default().body(400, r#"{"why":"line 1: me: must be a four-character locator"}"#).body(200, r#"{"result":"stored"}"#);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert_eq!((http.gz_requests().len(), s.view().refused, s.view().phase.as_str()), (2, 1, "done"));
    let http = Fake::default();
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert!(http.gz_requests().is_empty());
    let _ = ok;
}

/// Where history stops is set by the program when live sending first begins, never by the window.
#[test]
fn the_window_cannot_set_where_history_stops() {
    let s = Station::new();
    let edited = Settings { heard_from: Some(1), ..s.core().settings().clone() };
    s.core().save_settings(edited).unwrap();
    assert_eq!(s.core().settings().heard_from, None);
}

/// JTDX's folder, beside WSJT-X's, holding `text` in a monthly ALL.TXT.
fn jtdx_folder(s: &Station, text: &str) -> PathBuf {
    let folder = s.dir.join("JTDX");
    fs::create_dir_all(&folder).unwrap();
    append(&folder.join("202001_ALL.TXT"), text);
    folder
}

/// A JTDX 2.2.159 decode or transmission at `t`, after a dial line on 20 m.
fn jtdx_rx(t: u64, message: &str) -> String {
    format!("20{}  14.074 MHz  FT8 JTDX v2.2.159\n20{}  -5  0.0 1000 ~ {message}\n", stamp(t), stamp(t))
}

fn all_sent(http: &Fake) -> String {
    http.gz_requests().iter().map(|(_, gz)| gunzip(gz)).collect()
}

fn stored(n: usize) -> Fake {
    (0..n).fold(Fake::default(), |f, _| f.body(200, r#"{"result":"stored"}"#))
}

/// A JTDX whose JTDX.ini says WriteDecodedALLTXT=false writes only decodes with my callsign:
/// its files are not read, as live sends nothing from it.
#[test]
fn a_jtdx_set_to_write_only_my_decodes_is_not_read() {
    for (write_decoded, sent) in [(None, true), (Some(true), true), (Some(false), false)] {
        let s = Station::new();
        let jtdx = jtdx_folder(&s, &jtdx_rx(D1 + 3645, "CQ Q0JTX FN42"));
        s.core().program_settings("JTDX", Some(ProgramSettings { write_decoded, ..Default::default() }));
        let http = stored(3);
        s.core().history_press().unwrap();
        let found = || vec![(Program::Wsjtx, s.folder.clone()), (Program::Jtdx, jtdx.clone())];
        core::history_pass(&s.core, &http, T0, &found, &mut |_| {});
        assert_eq!(all_sent(&http).contains("Q0JTX"), sent, "{write_decoded:?}");
        assert_eq!(http.gz_requests().len(), 2, "WSJT-X's days are sent either way");
        assert_eq!(s.view().phase, "done");
    }
}

/// A JTDX day whose every decode holds my callsign was written with "decoded messages" off:
/// left out, its lines counted with those not used.
#[test]
fn a_jtdx_day_with_only_my_decodes_is_left_out_and_counted() {
    let s = Station::new();
    let jtdx = jtdx_folder(&s, &(jtdx_rx(D1 + 3 * DAY + 600, "Q0RX Q0XYZ -09") + &jtdx_rx(D1 + 3 * DAY + 630, "Q0XYZ <Q0RX> RR73")));
    let http = stored(2);
    s.core().history_press().unwrap();
    let found = || vec![(Program::Wsjtx, s.folder.clone()), (Program::Jtdx, jtdx.clone())];
    core::history_pass(&s.core, &http, T0, &found, &mut |_| {});
    let days: Vec<u64> = requests(&http).iter().map(|(_, l)| day_of(l)).collect();
    assert_eq!(days, vec![D1 / DAY, D1 / DAY + 1]);
    assert!(!all_sent(&http).contains("Q0XYZ -09"));
    assert_eq!((s.view().unreadable, s.view().phase.as_str()), (2, "done"));
}

/// WSJT-X 1.8.0 to 2.0.0 write no dial line when the dial moves to 30 MHz or above, so their
/// decodes may carry a stale band: with no transmission on their dial after them they are
/// left out, and counted with the lines not used.
#[test]
fn decodes_whose_dial_is_not_known_for_sure_are_left_out_and_counted() {
    let s = Station::new();
    let t = D1 + 3 * DAY + 3600;
    let st = stamp(t);
    let header = format!("20{}-{}-{} {}:{}  14.074 MHz  FT8\n", &st[0..2], &st[2..4], &st[4..6], &st[7..9], &st[9..11]);
    let old = format!("{header}{} -12  0.3 1234 ~  CQ Q0OLDA FN42          \n{} -15  0.2 1500 ~  CQ Q0OLDB EM12          \n", &stamp(t + 15)[7..], &stamp(t + 30)[7..]);
    append(&s.folder.join("ALL.TXT"), &old);
    let http = stored(3);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert!(!all_sent(&http).contains("Q0OLD"), "no flagged decode is sent");
    assert_eq!(requests(&http).len(), 2, "the other days still go");
    assert_eq!((s.view().unreadable, s.view().phase.as_str()), (2, "done"));
}

/// Decision 206: the same decodes followed by a transmission on their dial, with no header
/// between, were heard on that dial, and are sent.
#[test]
fn decodes_proven_by_a_transmission_on_their_dial_are_sent() {
    let s = Station::new();
    let t = D1 + 3 * DAY + 3600;
    let st = stamp(t);
    let header = format!("20{}-{}-{} {}:{}  14.074 MHz  FT8\n", &st[0..2], &st[2..4], &st[4..6], &st[7..9], &st[9..11]);
    let old = format!("{header}{} -12  0.3 1234 ~  CQ Q0OLDA FN42          \n{} -15  0.2 1500 ~  CQ Q0OLDB EM12          \n", &stamp(t + 15)[7..], &stamp(t + 30)[7..]);
    let tx = format!("{}  Transmitting 14.074 MHz  FT8:  Q0OLDB Q0RX EN52\n", stamp(t + 45));
    append(&s.folder.join("ALL.TXT"), &(old + &tx));
    let http = stored(3);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let all = all_sent(&http);
    assert!(all.contains("CQ Q0OLDA FN42") && all.contains("CQ Q0OLDB EM12"), "{all}");
    assert_eq!(requests(&http).len(), 3);
    assert_eq!((s.view().unreadable, s.view().phase.as_str()), (0, "done"));
}

/// One line stamped in the future (a clock set wrong) does not hide the days after it.
#[test]
fn a_line_stamped_in_the_future_is_dropped_and_counted_and_the_days_after_it_still_go() {
    let s = Station::new();
    let mut text = String::new();
    text += &rx(D1 + 3600, "CQ Q0XYZ FN42");
    text += &tx(D1 + 3615, "Q0XYZ Q0RX EN52");
    text += &tx(T0 + 365 * DAY, "Q0XYZ Q0RX EN52");
    text += &rx(D1 + DAY + 7200, "CQ Q0BBB JO22");
    text += &rx(D1 + 2 * DAY + 600, "CQ Q0CCC FN31");
    text += &tx(D1 + 2 * DAY + 615, "Q0CCC Q0RX EN52");
    fs::write(s.folder.join("ALL.TXT"), text).unwrap();
    let http = stored(3);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let days: Vec<u64> = requests(&http).iter().map(|(_, l)| day_of(l)).collect();
    assert_eq!(days, vec![D1 / DAY, D1 / DAY + 1, D1 / DAY + 2]);
    assert_eq!((s.view().unreadable, s.view().phase.as_str()), (1, "done"));
}

/// Pause, or a switch turned off, stops the reading of the files too, not only the sending.
#[test]
fn pause_stops_the_reading_of_the_files() {
    let s = Station::new();
    let http = Fake::default();
    s.core().history_press().unwrap();
    let found = || {
        s.core().history_pause();
        s.found()
    };
    core::history_pass(&s.core, &http, T0, &found, &mut |_| {});
    assert!(http.gz_requests().is_empty());
    let v = s.view();
    assert_eq!((v.phase.as_str(), v.note.as_str()), ("paused", words::NOTE_PAUSED));
    assert!(v.groups.is_empty(), "the files were read through after the pause");

    // Each reading asks before every line, and stops when told.
    let files = history::all_txt_files(&s.found());
    let asked = Cell::new(0);
    let go = || {
        asked.set(asked.get() + 1);
        asked.get() < 3
    };
    assert_eq!(history::scan(&files, None, "Q0RX", T0, &go).err().map(|e| e.kind()), Some(std::io::ErrorKind::Interrupted));
    assert_eq!(asked.get(), 3);
    let mut days = history::Days::open(&files, "Q0RX", T0, T0).unwrap();
    assert!(days.next_day(&|| true).unwrap().is_some());
    assert_eq!(days.next_day(&|| false).err().map(|e| e.kind()), Some(std::io::ErrorKind::Interrupted));
}

/// Free text such as "TNX Q0ZZZ 73" names no callsign: no group to tick is made from it.
#[test]
fn free_text_transmissions_make_no_group() {
    let s = Station::new();
    append(&s.folder.join("ALL.TXT"), &(rx(D1 + 4 * DAY, "CQ Q0XYZ FN42") + &tx(D1 + 4 * DAY + 15, "TNX Q0ZZZ 73")));
    s.core().history_press().unwrap();
    s.pass(&stored(2), &mut Vec::new());
    let groups: Vec<String> = s.view().groups.iter().map(|g| g.group.clone()).collect();
    assert_eq!(groups, vec![String::new(), "Q0OLD".to_string()]);
}

/// A part is at most 16 MiB unzipped, as the server takes it.
#[test]
fn a_part_is_at_most_16_mib_unzipped() {
    assert_eq!(history::MAX_PART_RAW, 16 * 1024 * 1024);
    let lines: Vec<String> = (0..20_000).map(|i| format!("{i:06}{}", "x".repeat(1000))).collect();
    let pieces = history::pack(&lines, history::MAX_PART_GZ).unwrap();
    assert_eq!(pieces.len(), 2);
    assert!(pieces.iter().all(|p| gunzip(&p.gz).len() <= 16 * 1024 * 1024));
}

// The install key (the owner, 2026-12-14): a callsign's history belongs to the first install
// that sends it, so every part carries this install's key.
#[test]
fn every_part_carries_the_same_install_key_and_it_is_kept_across_restarts() {
    let mut s = Station::new();
    let http = stored(2);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let keys = http.keys();
    assert_eq!(keys.len(), 2);
    let key = keys[0].clone();
    assert!(keys.iter().all(|k| *k == key), "{keys:?}");
    // At least 128 bits, in the characters the server takes.
    assert!(key.len() >= 32 && key.len() <= 128 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{key}");

    // Opened again, with a new day in the file: the same key.
    s.reopen();
    append(&s.folder.join("ALL.TXT"), &rx(D1 + 3 * DAY + 600, "CQ Q0DDD FN31"));
    let http = stored(1);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert_eq!(http.keys(), vec![key.clone()]);

    // Another install makes its own.
    let other = Station::new();
    let http = stored(2);
    other.core().history_press().unwrap();
    other.pass(&http, &mut Vec::new());
    assert_ne!(http.keys()[0], key);
}

#[test]
fn the_install_key_is_not_derived_from_the_station_and_is_never_shown() {
    let s = Station::new();
    // The server's refusal for another install's callsign pauses the run with its reason.
    let why = "heard: this callsign's history belongs to the install that sent it first; if that was not you, ask for it to be removed at openspotting.org/your-data";
    let http = Fake::default().body(409, &format!(r#"{{"why":"{why}"}}"#));
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let key = http.keys()[0].clone();
    let v = s.view();
    assert_eq!(v.phase, "paused");
    assert!(v.note.contains(why), "{}", v.note);
    // Not in anything the window is given, nor in the settings file the window's choices go to.
    let shown = serde_json::to_string(&s.core().view(T0)).unwrap();
    assert!(!shown.contains(&key));
    let settings = fs::read_to_string(s.dir.join("config").join("settings.json")).unwrap();
    assert!(!settings.contains(&key));
    // Not the callsign, the locator or the folder in any form.
    for word in ["Q0RX", "EN52", s.dir.to_str().unwrap()] {
        assert!(!key.to_ascii_uppercase().contains(&word.to_ascii_uppercase()));
    }
}

/// The Companion keeps no log: nothing in its source prints, so the key cannot reach one.
#[test]
fn the_companion_writes_no_log_the_key_could_reach() {
    for entry in fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("src")).unwrap() {
        let path = entry.unwrap().path();
        let text = fs::read_to_string(&path).unwrap();
        for printer in ["println!", "eprintln!", "print!(", "eprint!(", "dbg!", "log::", "tracing::"] {
            assert!(!text.contains(printer), "{} uses {printer}", path.display());
        }
    }
}

// A new key is made only when there is no key file (the owner, 2026-12-14). A file that is
// there but cannot be read as a key is never overwritten: a new key would lose the callsign's
// history to the install's own earlier uploads. History is not sent, and the window says why.
#[test]
fn a_key_file_that_cannot_be_read_is_kept_as_it_is_and_history_is_not_sent() {
    for bad in [&[0xff, 0xfe, 0x00][..], b"not a key", &[b'a'; 63][..]] {
        let mut s = Station::new();
        let path = s.dir.join("config").join("install-key");
        fs::write(&path, bad).unwrap();
        s.reopen();
        assert_eq!(fs::read(&path).unwrap(), bad);
        // The fake answers nothing: a request would fail the test.
        let http = Fake::default();
        s.core().history_press().unwrap();
        s.pass(&http, &mut Vec::new());
        assert!(http.keys().is_empty());
        let v = s.view();
        assert_eq!((v.phase.as_str(), v.note.as_str()), ("paused", words::NOTE_KEY_UNREADABLE));
        assert_eq!(fs::read(&path).unwrap(), bad, "{bad:?}");
    }
}

/// A key file that the system will not read (here a folder in its place): the same, not a new key.
#[test]
fn a_key_file_the_system_cannot_read_is_an_error_not_a_new_key() {
    let mut s = Station::new();
    let path = s.dir.join("config").join("install-key");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    s.reopen();
    let http = Fake::default();
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert!(http.keys().is_empty());
    let v = s.view();
    assert_eq!((v.phase.as_str(), v.note.as_str()), ("paused", words::NOTE_KEY_UNREADABLE));
    assert!(path.is_dir());
    assert!(!s.dir.join("config").join("install-key.new").exists());
}

#[test]
fn a_new_key_is_written_whole_and_readable_only_by_this_user() {
    let dir = Dir::new("key");
    let config = dir.path().join("config");
    let key = install_key(&config).unwrap();
    assert_eq!(fs::read_to_string(config.join("install-key")).unwrap(), key);
    assert_eq!(install_key(&config).unwrap(), key);
    // Written beside it and renamed into place: nothing else is left in the folder.
    let names: Vec<_> = fs::read_dir(&config).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names, ["install-key"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(config.join("install-key")).unwrap().permissions().mode() & 0o777, 0o600);
    }
}

#[test]
fn a_key_that_cannot_be_kept_is_an_error_not_a_key() {
    let dir = Dir::new("key");
    let config = dir.path().join("config");
    // The file the key is first written to cannot be made: a folder stands where it would be.
    fs::create_dir_all(config.join("install-key.new")).unwrap();
    assert_eq!(install_key(&config), Err(words::NOTE_KEY_UNSAVED.to_string()));
    assert!(!config.join("install-key").exists());
}

/// No key file, and the folder cannot be written to: no key is used, so nothing is sent, and
/// the next run tries again rather than each run sending under a new key.
#[cfg(unix)]
#[test]
fn a_key_that_cannot_be_written_stops_history() {
    use std::os::unix::fs::PermissionsExt;
    let mut s = Station::new();
    let config = s.dir.join("config");
    fs::remove_file(config.join("install-key")).unwrap();
    fs::set_permissions(&config, fs::Permissions::from_mode(0o555)).unwrap();
    // A user the folder's permissions do not stop (root) cannot run this test.
    if fs::write(config.join("probe"), "").is_ok() {
        fs::set_permissions(&config, fs::Permissions::from_mode(0o755)).unwrap();
        return;
    }
    s.core = Mutex::new(Core::open(&config, &s.dir.join("data")).unwrap());
    s.core().program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("Q0RX".into()), my_grid: Some("EN52wa".into()), ..Default::default() }));
    let http = Fake::default();
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    fs::set_permissions(&config, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(http.keys().is_empty());
    let v = s.view();
    assert_eq!((v.phase.as_str(), v.note.as_str()), ("paused", words::NOTE_KEY_UNSAVED));
    assert!(!config.join("install-key").exists());
}

// The install key is the ownership credential for a callsign's history (decision 175), so it
// goes only over HTTPS to OSN's own server. Any other server address: no request at all, so
// neither the key nor the history leaves the computer, and the window says why.
#[test]
fn the_install_key_goes_only_to_https_api_openspotting_org() {
    for server in [
        "http://api.openspotting.org",
        "https://osn.example",
        "https://api.openspotting.org.example",
        "https://api.openspotting.org@osn.example",
        "https://api.openspotting.org:8443",
        "http://127.0.0.1:8787",
    ] {
        let s = Station::new();
        s.set(|settings| settings.server = server.into());
        // The fake answers nothing: a request would fail the test.
        let http = Fake::default();
        s.core().history_press().unwrap();
        s.pass(&http, &mut Vec::new());
        assert!(http.keys().is_empty(), "{server}");
        let v = s.view();
        assert_eq!((v.phase.as_str(), v.note.as_str()), ("paused", words::NOTE_SERVER_NOT_OSN), "{server}");
    }
    for server in ["https://api.openspotting.org", "https://api.openspotting.org/"] {
        let s = Station::new();
        s.set(|settings| settings.server = server.into());
        let http = stored(2);
        s.core().history_press().unwrap();
        s.pass(&http, &mut Vec::new());
        assert_eq!(http.keys().len(), 2, "{server}");
        assert!(http.gz_requests().iter().all(|(url, _)| url.starts_with("https://api.openspotting.org/v0/heard/history?")), "{server}");
    }
}

/// The transmitting slots of every part sent, as JSON.
fn tx_slots(http: &Fake) -> Vec<serde_json::Value> {
    requests(http).into_iter().flat_map(|(_, lines)| lines).flat_map(|l| l["slots"].as_array().unwrap().clone()).filter(|s| s["tx"] == true).collect()
}

// Decisions 202 and 212 (answer 3): with "Send contact outcomes" on, a history transmitting
// slot carries the message and its audio offset, and never a power; off, only tx: true, as
// 0.4.0 sent.
#[test]
fn transmitting_slots_carry_the_message_and_offset_only_with_outcomes_on() {
    let s = Station::new();
    s.set(|s| s.power_w = Some(40.0));
    assert!(s.core().settings().sends_outcomes(), "on unless turned off (decision 47)");
    let http = stored(2);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert_eq!(tx_slots(&http), vec![serde_json::json!({"t":D1 + 3615,"tx":true,"msg":"Q0XYZ Q0RX EN52","df":1500})]);

    let s = Station::new();
    s.set(|s| s.send_outcomes = false);
    let http = stored(2);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert_eq!(tx_slots(&http), vec![serde_json::json!({"t":D1 + 3615,"tx":true})]);
}

// Review B3 of 8cabdca (decision 212, answer 3): "Send contact outcomes" turned off during a
// run, after a day's parts were made and before they are sent: from then on no request
// carries what was sent. The run goes on, as live goes on sending decodes.
#[test]
fn turning_outcomes_off_mid_run_sends_nothing_more_of_what_was_sent() {
    let s = Station::new();
    append(&s.folder.join("ALL.TXT"), &(tx(D1 + 3 * DAY + 15, "Q0XYZ Q0RX EN52") + &rx(D1 + 3 * DAY + 30, "Q0RX Q0XYZ -05")));
    let http = stored(3);
    s.core().history_press().unwrap();
    let found = || s.found();
    let mut waits = 0;
    // Turned off during the wait before the third request, the day with the second transmission.
    core::history_pass(&s.core, &http, T0, &found, &mut |_| {
        waits += 1;
        if waits == 2 {
            s.set(|x| x.send_outcomes = false);
        }
    });
    let tx: Vec<Vec<serde_json::Value>> = requests(&http)
        .into_iter()
        .map(|(_, lines)| lines.iter().flat_map(|l| l["slots"].as_array().unwrap().clone()).filter(|s| s["tx"] == true).collect())
        .collect();
    assert_eq!(
        tx,
        vec![
            vec![serde_json::json!({"t":D1 + 3615,"tx":true,"msg":"Q0XYZ Q0RX EN52","df":1500})],
            vec![],
            vec![serde_json::json!({"t":D1 + 3 * DAY + 15,"tx":true})],
        ]
    );
    assert_eq!(s.view().phase, "done");
}

// Decision 210: a 6-character locator in my own transmitted message is cut to 4 characters.
#[test]
fn a_six_character_locator_in_a_transmission_is_cut_to_four() {
    let s = Station::new();
    // The day's callsign comes from a standard message; one with a 6-character locator is
    // not one (`sender`), so alone it would leave the day under no callsign.
    let day = rx(D1 + 3 * DAY, "CQ Q2DX JO22") + &tx(D1 + 3 * DAY + 15, "Q2DX Q0RX JO22OI") + &tx(D1 + 3 * DAY + 45, "Q2DX Q0RX EN52");
    // Free text too (review B1 of 8cabdca), an 8-character locator as well, and a locator told
    // to a station, which is no callsign (review of 49bfa75): the day stays mine, not split.
    let day = day + &tx(D1 + 3 * DAY + 75, "TNX JO22OI 73") + &tx(D1 + 3 * DAY + 135, "Q2DX JO22OI") + &tx(D1 + 3 * DAY + 165, "JO22OI Q0RX") + &tx(D1 + 3 * DAY + 105, "QTH JO22OI45.") + &rx(D1 + 3 * DAY + 120, "CQ Q0ZZZ FN42") + &rx(D1 + 3 * DAY + 180, "CQ Q0ZZY FN42");
    append(&s.folder.join("ALL.TXT"), &day);
    let http = stored(3);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let sent = all_sent(&http);
    assert!(sent.contains(r#""msg":"Q2DX Q0RX JO22""#), "{sent}");
    assert!(sent.contains(r#""msg":"Q2DX JO22""#) && sent.contains(r#""msg":"JO22 Q0RX""#), "{sent}");
    assert!(s.view().groups.iter().all(|g| !g.group.contains("JO22")), "a locator made a group");
    assert!(sent.contains(r#""msg":"TNX JO22 73""#) && sent.contains(r#""msg":"QTH JO22.""#), "{sent}");
    assert!(!sent.contains("JO22OI"), "{sent}");
}

// Decision 210 with callsigns shaped as locators (cty.dat: RP Victory-Day calls, GB22GD): a
// QSO with RP80AB keeps the peer whole, as the station decoded sending before my call, and the
// day stays mine; a day I sent as GB22GD is that callsign's group, never a cut "GB22".
#[test]
fn a_qso_with_a_station_shaped_as_a_locator_keeps_its_callsign() {
    let s = Station::new();
    let qso = rx(D1 + 3 * DAY, "CQ RP80AB KO85") + &tx(D1 + 3 * DAY + 15, "RP80AB Q0RX EN52") + &rx(D1 + 3 * DAY + 30, "Q0RX RP80AB -05") + &tx(D1 + 3 * DAY + 45, "RP80AB Q0RX R-12") + &tx(D1 + 3 * DAY + 75, "RP80AB Q0RX 73");
    let special = tx(D1 + 4 * DAY + 15, "CQ GB22GD IO91") + &rx(D1 + 4 * DAY + 30, "GB22GD Q2DX EN52") + &tx(D1 + 4 * DAY + 45, "Q2DX GB22GD -05");
    append(&s.folder.join("ALL.TXT"), &(qso + &special));
    let http = stored(3);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let sent = all_sent(&http);
    for msg in ["RP80AB Q0RX EN52", "RP80AB Q0RX R-12", "RP80AB Q0RX 73"] {
        assert!(sent.contains(&format!(r#""msg":"{msg}""#)), "{msg}: {sent}");
    }
    let groups: Vec<String> = s.view().groups.iter().map(|g| g.group.clone()).collect();
    assert_eq!(groups, vec!["GB22GD".to_string(), "Q0OLD".to_string()]);
}

// Review of ecf566c, B1: a free-text "CQ JO22OI" makes no JO22OI group, and with every group
// ticked nothing sent holds JO22OI.
#[test]
fn a_free_text_cq_with_a_locator_makes_no_group_and_sends_no_locator() {
    let s = Station::new();
    let mine = tx(D1 + 3 * DAY + 15, "CQ Q0RX EN52") + &tx(D1 + 3 * DAY + 45, "CQ JO22OI") + &tx(D1 + 3 * DAY + 75, "Q2DX JO22OI");
    let alone = tx(D1 + 4 * DAY + 45, "CQ JO22OI") + &tx(D1 + 4 * DAY + 75, "Q2DX JO22OI");
    append(&s.folder.join("ALL.TXT"), &(mine + &alone));
    let first = stored(8);
    s.core().history_press().unwrap();
    s.pass(&first, &mut Vec::new());
    let groups: Vec<String> = s.view().groups.iter().map(|g| g.group.clone()).collect();
    assert_eq!(groups, vec![String::new(), "Q0OLD".to_string()]);
    for g in &groups {
        s.core().history_tick(g, true).unwrap();
    }
    let second = stored(8);
    s.core().history_press().unwrap();
    s.pass(&second, &mut Vec::new());
    let sent = all_sent(&first) + &all_sent(&second);
    assert!(sent.contains(r#""msg":"CQ JO22""#) && sent.contains(r#""msg":"Q2DX JO22""#), "{sent}");
    assert!(!sent.contains("JO22OI"), "{sent}");
}

// The first reading reads a locator-shaped sender beside a plain word 1 as the days do: today's
// callsign RA27AA in "Q2DX RA27AA -05" is mine, so that day makes no group to tick.
#[test]
fn the_first_reading_takes_todays_callsign_shaped_as_a_locator_for_mine() {
    let s = Station::new();
    append(&s.folder.join("ALL.TXT"), &(rx(D1 + 4 * DAY, "CQ Q2DX FN42") + &tx(D1 + 4 * DAY + 15, "Q2DX RA27AA -05")));
    let files = history::all_txt_files(&s.found());
    let groups: Vec<String> = history::scan(&files, None, "RA27AA", T0, &|| true).unwrap().groups.into_iter().map(|g| g.group).collect();
    assert_eq!(groups, vec!["Q0OLD".to_string(), "Q0RX".to_string()]);
}

// Decision 212: every part goes as format 2.
#[test]
fn every_part_goes_as_format_2() {
    for outcomes in [true, false] {
        let s = Station::new();
        s.set(|s| s.send_outcomes = outcomes);
        let http = stored(2);
        s.core().history_press().unwrap();
        s.pass(&http, &mut Vec::new());
        let urls: Vec<String> = http.gz_requests().into_iter().map(|(u, _)| u).collect();
        assert_eq!(urls, vec!["https://api.openspotting.org/v0/heard/history?part=1&of=1&fmt=2"; 2]);
    }
}

// Decision 212 (answer 5): a day 0.4.0 sent is sent again where it changed (it holds a
// transmission, whose message is now sent), and not where it did not.
#[test]
fn days_sent_under_0_4_0_are_sent_again_where_they_changed() {
    let s = Station::new();
    s.set(|s| s.send_outcomes = false);
    s.core().history_press().unwrap();
    s.pass(&stored(2), &mut Vec::new());
    s.set(|s| s.send_outcomes = true);
    let http = stored(1);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let again = requests(&http);
    assert_eq!(again.len(), 1, "only the day with a transmission changed");
    assert_eq!(day_of(&again[0].1), D1 / DAY);
    assert!(again[0].0.ends_with("&fmt=2"));
    assert_eq!(s.view().phase, "done");
}

/// The settings as 0.4.0 left them: without the history notice's field.
fn as_left_by_0_4_0(s: &mut Station) {
    let path = s.dir.join("config").join("settings.json");
    let mut v: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    v.as_object_mut().unwrap().remove("history_notice");
    fs::write(&path, v.to_string()).unwrap();
    s.reopen();
}

// Decision 212 (answer 5): an install that pressed "Send history" under 0.4.0 is asked, once,
// to send it again; pressing the button answers it.
#[test]
fn an_install_that_sent_history_under_0_4_0_is_asked_once_to_send_again() {
    let mut s = Station::new();
    s.set(|s| s.send_outcomes = false);
    s.core().history_press().unwrap();
    s.pass(&stored(2), &mut Vec::new());
    s.set(|s| s.send_outcomes = true);
    as_left_by_0_4_0(&mut s);
    let view = s.view();
    assert!(view.notice);
    assert_eq!(view.words.notice, words::NOTICE);
    s.reopen();
    assert!(s.view().notice, "until it is answered");
    s.core().history_press().unwrap();
    assert!(!s.view().notice);
    s.reopen();
    assert!(!s.view().notice, "once");
}

#[test]
fn a_new_install_is_never_asked_to_send_history_again() {
    let mut s = Station::new();
    assert!(!s.view().notice);
    s.core().history_press().unwrap();
    s.pass(&stored(2), &mut Vec::new());
    s.reopen();
    assert!(!s.view().notice, "history sent by this version needs no second press");
}

#[test]
fn the_notice_to_send_again_is_not_shown_while_outcomes_are_off() {
    let mut s = Station::new();
    s.core().history_press().unwrap();
    s.pass(&stored(2), &mut Vec::new());
    as_left_by_0_4_0(&mut s);
    assert!(s.view().notice);
    s.set(|s| s.send_outcomes = false);
    assert!(!s.view().notice, "it says the text of my transmissions is sent: not while it is not");
    s.set(|s| s.send_outcomes = true);
    assert!(s.view().notice);
    // Review should-fix 1 of 8cabdca: a press while it is not shown does not answer it.
    s.set(|s| s.send_outcomes = false);
    s.core().history_press().unwrap();
    s.set(|s| s.send_outcomes = true);
    assert!(s.view().notice, "pressed while the notice was hidden: it is still to be seen");
}

#[test]
fn the_window_cannot_set_the_notice_to_send_again() {
    let s = Station::new();
    s.set(|s| s.history_notice = Some(true));
    assert!(!s.view().notice);
}

#[test]
fn an_install_from_0_4_0_that_never_sent_history_is_not_asked_to_send_it_again() {
    let mut s = Station::new();
    as_left_by_0_4_0(&mut s);
    assert!(!s.view().notice);
}

// A bug in 0.4.0 (the slot rule in `day_parts`): a transmission keyed a second before
// midnight belongs to the next day's first slot, as live; the day before keeps its decodes.
#[test]
fn a_transmission_keyed_a_second_before_midnight_goes_with_the_next_day() {
    let s = Station::new();
    let text = rx(D1 + DAY - 15, "CQ Q0XYZ FN42") + &tx(D1 + DAY - 1, "Q0XYZ Q0RX EN52") + &rx(D1 + DAY + 15, "Q0RX Q0XYZ -05");
    fs::write(s.folder.join("ALL.TXT"), text).unwrap();
    let http = stored(2);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let slots: Vec<Vec<(u64, bool)>> = requests(&http)
        .into_iter()
        .map(|(_, lines)| lines.iter().flat_map(|l| l["slots"].as_array().unwrap().clone()).map(|s| (s["t"].as_u64().unwrap(), s["tx"] == true)).collect())
        .collect();
    assert_eq!(slots, vec![vec![(D1 + DAY - 15, false)], vec![(D1 + DAY, true), (D1 + DAY + 15, false)]]);
    assert_eq!(s.view().unreadable, 0);
}

/// Decodes sent, by the UTC day of their slot.
fn decodes_by_day(http: &Fake) -> std::collections::BTreeMap<u64, usize> {
    let mut out = std::collections::BTreeMap::new();
    for s in requests(http).into_iter().flat_map(|(_, lines)| lines).flat_map(|l| l["slots"].as_array().unwrap().clone()) {
        *out.entry(s["t"].as_f64().unwrap() as u64 / DAY).or_default() += s["dec"].as_array().map_or(0, Vec::len);
    }
    out
}

// Review B2 of 8cabdca: a transmission keyed a second before midnight is the next day's, but
// a decode of the slot before it, written after it (a late decoding pass), is still the day
// before's, and the next day's decodes all go. Was: 0 of 40 sent, 41 unreadable.
#[test]
fn a_late_decode_written_after_a_transmission_keyed_before_midnight_loses_no_day() {
    for (mode, period) in [("FT8", 15u64), ("FT4", 8)] {
        let s = Station::new();
        let m = D1 + 5 * DAY;
        let rx = |t: u64, msg: &str| rx(t, msg).replace("Rx FT8", &format!("Rx {mode}"));
        let tx = |t: u64, msg: &str| tx(t, msg).replace("Tx FT8", &format!("Tx {mode}"));
        let mut text = rx(m - 30, "CQ Q0XYZ FN42") + &tx(m - 1, "Q0XYZ Q0RX EN52") + &rx(m - period, "CQ Q0AAA FN42");
        for k in 1..=40 {
            text += &rx(m + 30 * k, &format!("CQ Q0B{} FN42", (b'A' + (k % 26) as u8) as char));
        }
        append(&s.folder.join("ALL.TXT"), &text);
        let http = stored(8);
        s.core().history_press().unwrap();
        s.pass(&http, &mut Vec::new());
        let by_day = decodes_by_day(&http);
        assert_eq!((by_day.get(&(m / DAY - 1)), by_day.get(&(m / DAY))), (Some(&2), Some(&40)), "{mode}: {by_day:?}");
        assert!(tx_slots(&http).iter().any(|x| x["t"] == m), "{mode}: the transmission is the next day's first slot");
        assert_eq!(s.view().unreadable, 0, "{mode}");
    }
}

// The same rule when the day's stamps hold nothing but that transmission: the reading goes
// on to the next day, and the days after it.
#[test]
fn a_day_whose_only_line_is_a_transmission_keyed_before_midnight_stops_nothing() {
    let s = Station::new();
    let m = D1 + 5 * DAY;
    append(&s.folder.join("ALL.TXT"), &(tx(m - 1, "Q0XYZ Q0RX EN52") + &rx(m + 15, "Q0RX Q0XYZ -05") + &rx(m + DAY + 15, "CQ Q0XYZ FN42")));
    let http = stored(8);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let by_day = decodes_by_day(&http);
    assert_eq!((by_day.get(&(m / DAY)), by_day.get(&(m / DAY + 1))), (Some(&1), Some(&1)), "{by_day:?}");
    assert!(tx_slots(&http).iter().any(|x| x["t"] == m));
    assert_eq!(s.view().unreadable, 0);
}

// Decision 212 (rev 57): a day sent with decodes left out because their band was not certain
// says how many, as `left` on each of its batches; the other days say nothing.
#[test]
fn a_day_with_decodes_left_out_says_how_many() {
    let s = Station::new();
    let t = D1 + 3 * DAY + 3600;
    let st = stamp(t);
    let header = format!("20{}-{}-{} {}:{}  14.074 MHz  FT8\n", &st[0..2], &st[2..4], &st[4..6], &st[7..9], &st[9..11]);
    let old = format!("{header}{} -12  0.3 1234 ~  CQ Q0OLDA FN42          \n{} -15  0.2 1500 ~  CQ Q0OLDB EM12          \n", &stamp(t + 15)[7..], &stamp(t + 30)[7..]);
    append(&s.folder.join("ALL.TXT"), &(old + &rx(t + 60, "CQ Q0GOOD FN42")));
    let http = stored(3);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    let left: Vec<(u64, Vec<serde_json::Value>)> = requests(&http).into_iter().map(|(_, l)| (day_of(&l), l.iter().map(|b| b["left"].clone()).collect())).collect();
    assert_eq!(left, vec![(D1 / DAY, vec![serde_json::Value::Null]), (D1 / DAY + 1, vec![serde_json::Value::Null]), (D1 / DAY + 3, vec![serde_json::json!(2)])]);
    assert!(!all_sent(&http).contains("Q0OLD"));
}

// ---- Decision 270: logging offline, uploading later -----------------------------------------

/// Presses "Send history" and gives what one pass sent, every request answered "stored".
fn press(s: &Station) -> Vec<Vec<serde_json::Value>> {
    let http = stored(20);
    s.core().history_press().unwrap();
    s.pass(&http, &mut Vec::new());
    assert_eq!(s.view().phase, "done");
    requests(&http).into_iter().map(|(_, l)| l).collect()
}

/// The callsign, day and locator of each part.
fn filed(sent: &[Vec<serde_json::Value>]) -> Vec<(String, u64, String)> {
    let word = |v: &serde_json::Value| v.as_str().unwrap().to_string();
    sent.iter()
        .map(|l| {
            assert!(l.iter().all(|b| b["me"] == l[0]["me"] && b["call"] == l[0]["call"]));
            (word(&l[0]["call"]), day_of(l) - D1 / DAY, word(&l[0]["me"]))
        })
        .collect()
}

fn part(call: &str, day: u64, grid: &str) -> (String, u64, String) {
    (call.to_string(), day, grid.to_string())
}

fn day(d: u64) -> String {
    history::date(D1 / DAY + d)
}

/// Five days as KH1/Q0RX, as WSJT-X writes them: no message shows a locator.
fn trip() -> String {
    (4..9).map(|d| rx(D1 + d * DAY, "CQ Q0XYZ FN42") + &tx(D1 + d * DAY + 15, "CQ KH1/Q0RX") + &rx(D1 + d * DAY + 30, "<KH1/Q0RX> Q0XYZ -05") + &tx(D1 + d * DAY + 45, "Q0XYZ <KH1/Q0RX> R-07")).collect()
}

// Promise 1: a day whose locator would come from the settings waits for the operator.
#[test]
fn a_day_that_shows_no_locator_is_not_sent_until_the_operator_confirms_one() {
    let mut s = Station::unlocated();
    assert_eq!(filed(&press(&s)), vec![part("Q0RX", 0, "EN52")], "only the day whose transmission shows its locator");
    assert!(s.view().line.contains("waiting for their locator: 1;"), "{}", s.view().line);
    let rows = s.view().locate;
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].call.as_str(), rows[0].from.clone(), rows[0].to.clone(), rows[0].given.as_str(), rows[0].grid.as_str()), ("Q0RX", day(1), day(1), "", "EN52"));
    assert_eq!(rows[0].label, words::locate("Q0RX", 1, &day(1), &day(1), ""));
    // Pressed again unanswered: still nothing of it.
    assert!(press(&s).is_empty());

    s.core().history_locate("Q0RX", "", &day(1), &day(1), "EN52").unwrap();
    // The answer sends nothing by itself, not even after a restart.
    let http = Fake::default();
    s.pass(&http, &mut Vec::new());
    assert!(http.gz_requests().is_empty());
    s.reopen();
    let sent = press(&s);
    assert_eq!(filed(&sent), vec![part("Q0RX", 1, "EN52")]);
    assert!(sent[0].iter().all(|b| b["settings"] == true), "its own transmissions did not show it");
    assert!(s.view().line.contains("sent with the locator you gave: 1;"), "{}", s.view().line);
    assert!(s.view().locate.is_empty());
    assert!(press(&s).is_empty());
}

#[test]
fn a_locator_typed_is_cut_to_four_characters_and_a_wrong_one_is_refused() {
    let s = Station::unlocated();
    press(&s);
    for wrong in ["", "AJ1", "ZZ10", "AJ1X", "AJ10x", "AJ10zz", "AJ10ab12", "Midway"] {
        assert_eq!(s.core().history_locate("Q0RX", "", &day(1), &day(1), wrong), Err(words::not_a_locator(wrong)), "{wrong}");
    }
    assert_eq!(s.core().history_locate("Q0RX", "", &day(5), &day(6), "AJ10"), Err(words::NO_SUCH_DAYS.to_string()));
    assert!(press(&s).is_empty(), "a refused locator sent the day");
    s.core().history_locate("Q0RX", "", &day(1), &day(1), " aj10KX ").unwrap();
    assert_eq!(s.view().locate[0].given, "AJ10");
    // Until it is sent it can be put right.
    s.core().history_locate("Q0RX", "AJ10", &day(1), &day(1), "AK01").unwrap();
    let sent = press(&s);
    assert_eq!(filed(&sent), vec![part("Q0RX", 1, "AK01")]);
    assert!(!serde_json::to_string(&sent).unwrap().to_uppercase().contains("AJ10KX"));
}

// Promise 1 for a station that moved: each run of days its own locator, the others untouched.
#[test]
fn days_can_be_given_different_locators() {
    let s = Station::unlocated();
    append(&s.folder.join("ALL.TXT"), &(3..8).map(|d| rx(D1 + d * DAY, "CQ Q0XYZ FN42")).collect::<String>());
    press(&s);
    s.core().history_locate("Q0RX", "", &day(4), &day(5), "AJ10").unwrap();
    // The rest of the span keeps no answer, and giving it one leaves days 4 and 5 alone.
    let rows: Vec<(String, String, String)> = s.view().locate.into_iter().map(|r| (r.from, r.to, r.given)).collect();
    assert_eq!(rows, vec![(day(1), day(7), String::new()), (day(4), day(5), "AJ10".to_string())]);
    s.core().history_locate("Q0RX", "", &day(3), &day(7), "EN52").unwrap();
    assert_eq!(filed(&press(&s)), vec![part("Q0RX", 3, "EN52"), part("Q0RX", 4, "AJ10"), part("Q0RX", 5, "AJ10"), part("Q0RX", 6, "EN52"), part("Q0RX", 7, "EN52")]);
}

// Promise 2: a prefix-style callsign's days are listed as sent, go only if ticked, never with
// the locator my plain callsign showed at home, and are stored under the plain callsign.
#[test]
fn days_under_my_callsign_with_a_prefix_are_listed_apart_and_sent_only_if_ticked() {
    let s = Station::new();
    // Before it a day as Q0RX/P: a suffix is the plain callsign's day, as before.
    append(&s.folder.join("ALL.TXT"), &(tx(D1 + 3 * DAY + 15, "CQ Q0RX/P EN53") + &rx(D1 + 3 * DAY + 30, "CQ Q0XYZ FN42") + &trip()));
    assert_eq!(filed(&press(&s)), vec![part("Q0RX", 0, "EN52"), part("Q0RX", 1, "EN52"), part("Q0RX", 3, "EN53")]);
    let groups: Vec<(String, String, bool)> = s.view().groups.into_iter().map(|g| (g.group, g.label, g.ticked)).collect();
    assert_eq!(groups[0], ("KH1/Q0RX".to_string(), words::group("KH1/Q0RX", 5, &day(4), &day(8)), false));
    assert!(s.view().locate.is_empty(), "nothing is asked about days not ticked");

    s.core().history_tick("KH1/Q0RX", true).unwrap();
    assert_eq!(s.view().locate.len(), 1, "asked as soon as it is ticked");
    assert!(press(&s).is_empty(), "ticked, but its locator is not given");
    s.core().history_locate("KH1/Q0RX", "", &day(4), &day(8), "AJ10").unwrap();
    assert_eq!(filed(&press(&s)), (4..9).map(|d| part("Q0RX", d, "AJ10")).collect::<Vec<_>>());
}

// The day of arrival: home in the morning, the trip in the evening. The server keeps one part
// a day for the plain callsign, so the whole day is listed under the prefix, never half of it.
#[test]
fn a_day_with_the_plain_and_the_prefixed_callsign_goes_whole_and_only_if_ticked() {
    let s = Station::new();
    append(&s.folder.join("ALL.TXT"), &(tx(D1 + 3 * DAY + 15, "CQ Q0RX EN52") + &rx(D1 + 3 * DAY + 30, "Q0RX Q0XYZ -05") + &tx(D1 + 3 * DAY + 50_010, "CQ KH1/Q0RX") + &rx(D1 + 3 * DAY + 50_025, "CQ Q0BBB FN42")));
    assert_eq!(filed(&press(&s)).len(), 2, "the two days before it");
    s.core().history_tick("KH1/Q0RX", true).unwrap();
    s.core().history_locate("KH1/Q0RX", "", &day(3), &day(3), "AJ10").unwrap();
    let sent = press(&s);
    assert_eq!(filed(&sent), vec![part("Q0RX", 3, "AJ10")]);
    assert_eq!(sent[0].iter().flat_map(|b| b["slots"].as_array().unwrap()).count(), 4);
}

/// Every file and folder under `dir`, with its text and when it was written.
fn held(dir: &Path) -> Vec<(PathBuf, String, std::time::SystemTime)> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir).unwrap().map(|e| e.unwrap().path()) {
        out.push((e.clone(), fs::read_to_string(&e).unwrap_or_default(), fs::metadata(&e).unwrap().modified().unwrap()));
        if e.is_dir() {
            out.extend(held(&e));
        }
    }
    out.sort();
    out
}

// Promise 3: the ALL.TXT files of both programs in a folder the operator chooses, and in the
// folders directly in it (one for each computer), are read with the usual ones, and only read.
#[test]
fn the_files_in_a_chosen_folder_are_read_as_the_usual_ones_and_never_written() {
    let s = Station::new();
    let chosen = s.dir.join("from the trip");
    let (a, b) = (chosen.join("laptop A"), chosen.join("laptop B"));
    fs::create_dir_all(b.join("deeper")).unwrap();
    fs::create_dir_all(&a).unwrap();
    append(&chosen.join("2026-11-ALL.TXT"), &rx(D1 + 5 * DAY, "CQ Q0ONE FN42"));
    append(&a.join("ALL.TXT"), &rx(D1 + 5 * DAY + 15, "CQ Q0TWO FN42"));
    append(&b.join("202611_ALL.TXT"), &jtdx_rx(D1 + 5 * DAY + 30, "CQ Q0THR FN42"));
    append(&chosen.join("notes.txt"), &rx(D1 + 5 * DAY, "CQ Q0NOT FN42"));
    append(&b.join("deeper").join("ALL.TXT"), &rx(D1 + 5 * DAY, "CQ Q0NOT FN42"));
    let before = held(&chosen);

    // Not chosen: as ever.
    assert_eq!(filed(&press(&s)).len(), 2);
    // A path as Windows copies it, in quotes. Choosing sends nothing.
    core::history_folder(&s.core, &format!(" \"{}\" ", chosen.display()), &day(4), &day(6)).unwrap();
    assert_eq!(s.view().folder, words::folder_now(chosen.to_str().unwrap(), &day(4), &day(6)));
    let http = Fake::default();
    s.pass(&http, &mut Vec::new());
    assert!(http.gz_requests().is_empty());

    append(&s.folder.join("ALL.TXT"), &rx(D1 + 5 * DAY + 45, "CQ Q0USU FN42"));
    press(&s);
    let row = s.view().locate.remove(0);
    s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
    let sent = press(&s);
    assert_eq!(sent.len(), 1, "one part for the day, whichever files hold it");
    assert_eq!(sent[0].iter().map(|b| b["me"].as_str().unwrap()).collect::<std::collections::BTreeSet<_>>(), ["AJ10", "EN52"].into(), "each with its own locator");
    let text = serde_json::to_string(&sent).unwrap();
    for call in ["Q0ONE", "Q0TWO", "Q0THR", "Q0USU"] {
        assert!(text.contains(call), "{call}: {text}");
    }
    assert!(!text.contains("Q0NOT"), "{text}");
    assert_eq!(held(&chosen), before, "the chosen folder was written to");

    core::history_folder(&s.core, "", "", "").unwrap();
    assert_eq!(s.view().folder, "");
}

#[test]
fn a_folder_that_is_not_there_or_holds_no_file_to_read_is_refused() {
    let s = Station::new();
    let gone = s.dir.join("gone").display().to_string();
    assert_eq!(core::history_folder(&s.core, &gone, &day(4), &day(6)), Err(words::no_folder(&gone)));
    let empty = s.dir.join("empty");
    fs::create_dir(&empty).unwrap();
    let empty = empty.display().to_string();
    assert_eq!(core::history_folder(&s.core, &empty, &day(4), &day(6)), Err(words::no_files_in(&empty)));
    assert_eq!(s.view().folder, "");
}

// Promise 4: a history begun with 0.5.1 goes on. Its ledger has no locators; the days it sent
// are not sent again and not asked about, though the locator set now is another.
#[test]
fn a_history_begun_with_0_5_1_goes_on_and_no_day_sent_is_sent_again_or_asked_about() {
    let mut s = Station::unlocated();
    append(&s.folder.join("ALL.TXT"), &rx(D1 + 3 * DAY, "CQ Q0DDD FN31"));
    // What 0.5.1 kept after sending the first two days, the second with the locator then set.
    let ledger = |grid: &str| {
        let t = Station::unlocated();
        press(&t);
        t.core().history_locate("Q0RX", "", &day(1), &day(1), grid).unwrap();
        press(&t);
        let mut v: serde_json::Value = serde_json::from_str(&fs::read_to_string(t.dir.join("data").join("history.json")).unwrap()).unwrap();
        v.as_object_mut().unwrap().remove("grids");
        assert_eq!(v["done"].as_object().unwrap().len(), 2);
        v
    };
    for then in ["EN52", "FN31"] {
        fs::create_dir_all(s.dir.join("data")).unwrap();
        fs::write(s.dir.join("data").join("history.json"), ledger(then).to_string()).unwrap();
        s.reopen();
        assert!(press(&s).is_empty(), "{then}");
        let rows: Vec<(String, String)> = s.view().locate.into_iter().map(|r| (r.from, r.to)).collect();
        assert_eq!(rows, vec![(day(3), day(3))], "{then}: only the day not sent yet");
    }
    s.core().history_locate("Q0RX", "", &day(3), &day(3), "EN52").unwrap();
    assert_eq!(filed(&press(&s)), vec![part("Q0RX", 3, "EN52")]);
}

// ---- Decision 273: a trip's files at an install that already sends live ----------------------

use std::collections::{BTreeMap, BTreeSet};

use osn_companion::http::{Http, NoReply};

/// The parts held of a day, by how many it was split into and their number.
type Parts = BTreeMap<(u32, u32), String>;

/// A server that keeps what it is sent by the rules of `src/heard-object.ts`: a history part is
/// replaced only by a longer one of its number, and a complete split retires a shorter one.
#[derive(Default)]
struct Server {
    /// No internet: nothing leaves the computer.
    down: std::sync::atomic::AtomicBool,
    /// Takes what is posted live, and the reply is lost.
    deaf: std::sync::atomic::AtomicBool,
    /// Answers every live request with this status, and takes nothing; 0 for none.
    says: std::sync::atomic::AtomicU16,
    live: Mutex<Vec<serde_json::Value>>,
    history: Mutex<BTreeMap<String, Parts>>,
    /// Every history text posted, taken or not.
    posted: Mutex<Vec<String>>,
}

/// A line as the proof compares it: slot, band, message.
type Line = (u64, String, String);

fn lines_of(batches: &[serde_json::Value]) -> Vec<Line> {
    let mut out = Vec::new();
    for b in batches {
        for s in b["slots"].as_array().unwrap() {
            let (t, band) = (s["t"].as_f64().unwrap() as u64, b["band"].as_str().unwrap().to_string());
            out.extend(s["dec"].as_array().into_iter().flatten().map(|d| (t, band.clone(), d["msg"].as_str().unwrap().to_string())));
            out.extend(s["msg"].as_str().map(|m| (t, band.clone(), m.to_string())));
        }
    }
    out
}

fn parsed(text: &str) -> Vec<serde_json::Value> {
    text.lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

impl Server {
    fn is_down(&self) -> bool {
        self.down.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn set_down(&self, down: bool) {
        self.down.store(down, std::sync::atomic::Ordering::Relaxed);
    }
    fn live_lines(&self) -> Vec<Line> {
        lines_of(&self.live.lock().unwrap())
    }
    /// What a reader takes as the history of `call`'s day.
    fn held(&self, key: &str) -> Vec<Line> {
        let held = self.history.lock().unwrap();
        let Some(day) = held.get(key) else { return Vec::new() };
        let ofs: BTreeSet<u32> = day.keys().map(|k| k.0).collect();
        let complete = ofs.into_iter().filter(|of| day.keys().filter(|k| k.0 == *of).count() == *of as usize);
        let of = complete.max_by_key(|of| day.iter().filter(|(k, _)| k.0 == *of).map(|(_, t)| t.len()).sum::<usize>());
        day.iter().filter(|(k, _)| Some(k.0) == of).flat_map(|(_, t)| lines_of(&parsed(t))).collect()
    }
    fn all_held(&self) -> Vec<Line> {
        let keys: Vec<String> = self.history.lock().unwrap().keys().cloned().collect();
        keys.iter().flat_map(|k| self.held(k)).collect()
    }
    fn posts(&self) -> usize {
        self.posted.lock().unwrap().len()
    }
}

impl Http for Server {
    fn post_json(&self, _: &str, body: &str) -> Result<Reply, NoReply> {
        if self.is_down() {
            return Err(NoReply { why: "host not found".into(), never_left: true });
        }
        let status = self.says.load(std::sync::atomic::Ordering::Relaxed);
        if status != 0 {
            return Ok(Reply { status, body: "{}".into(), retry_after: None });
        }
        let v: serde_json::Value = serde_json::from_str(body).unwrap();
        self.live.lock().unwrap().extend(v["batches"].as_array().unwrap().clone());
        if self.deaf.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("timeout: global".into());
        }
        Ok(Reply { status: 200, body: r#"{"refused":[]}"#.into(), retry_after: None })
    }
    fn post_gzip(&self, url: &str, _: &str, body: &[u8]) -> Result<Reply, String> {
        if self.is_down() {
            return Err("no route".into());
        }
        let text = gunzip(body);
        let number = |name: &str| url.split(name).nth(1).unwrap().split('&').next().unwrap().parse::<u32>().unwrap();
        let (part, of) = (number("part="), number("&of="));
        let first = &parsed(&text)[0];
        let key = format!("{}/{}", first["call"].as_str().unwrap(), first["slots"][0]["t"].as_f64().unwrap() as u64 / DAY - D1 / DAY);
        self.posted.lock().unwrap().push(text.clone());
        let mut held = self.history.lock().unwrap();
        let day = held.entry(key).or_default();
        let result = match day.get(&(of, part)) {
            Some(mine) if *mine == text => return ok("have it"),
            Some(mine) if mine.len() >= text.len() => return ok("longer held"),
            Some(_) => "replaced",
            None => "stored",
        };
        day.insert((of, part), text);
        let size = |of: u32| day.iter().filter(|(k, _)| k.0 == of).map(|(_, t)| t.len()).sum::<usize>();
        if day.keys().filter(|k| k.0 == of).count() == of as usize {
            let stale: Vec<_> = day.keys().filter(|k| k.0 != of && size(k.0) < size(of)).copied().collect();
            stale.iter().for_each(|k| {
                day.remove(k);
            });
        }
        ok(result)
    }
}

/// A home install that sends live, day after day, and a folder with a trip's files.
struct Trip {
    s: Station,
    server: Server,
    reader: Reader,
    chosen: PathBuf,
}

const LIVE_FROM: u64 = 2;

impl Trip {
    fn new() -> Trip {
        let s = Station::new();
        let chosen = s.dir.join("trip");
        fs::create_dir_all(chosen.join("laptop")).unwrap();
        fs::create_dir_all(chosen.join("own")).unwrap();
        // The laptop's file: days 3 to 9, one line in the hour home listens, one in another.
        for d in 3..10 {
            append(&chosen.join("laptop").join("ALL.TXT"), &(laptop(d)));
        }
        let reader = Reader::new(&s.dir.join("data"));
        fs::write(s.folder.join("ALL.TXT"), home(1)).unwrap();
        Trip { s, server: Server::default(), reader, chosen }
    }

    /// Home listens for a minute of day `d`, with the Companion on, and sends live.
    fn live(&mut self, d: u64) {
        let found = self.s.found();
        let t = at(d);
        self.s.core().poll_files(&mut self.reader, t - 5, &found);
        append(&self.s.folder.join("ALL.TXT"), &home(d));
        self.s.core().poll_files(&mut self.reader, t + 44, &found);
        self.s.core().tick(t + 120);
        self.s.core().tick(t + 200);
        core::heard_pass(&self.s.core, &self.server, t + 201);
    }

    fn own_copy(&self) {
        fs::copy(self.s.folder.join("ALL.TXT"), self.chosen.join("own").join("ALL.TXT")).unwrap();
    }

    fn choose(&self, first: u64, last: u64) {
        core::history_folder(&self.s.core, self.chosen.to_str().unwrap(), &day(first), &day(last)).unwrap();
    }

    fn press(&self) {
        self.s.core().history_press().unwrap();
        let found = || self.s.found();
        core::history_pass(&self.s.core, &self.server, T0, &found, &mut |_| {});
    }

    /// No line both ways, none twice, and nothing of the laptop's outside days 4 to 8. Gives
    /// the laptop's lines that arrived.
    fn proof(&self) -> BTreeSet<Line> {
        let (live, held) = (self.server.live_lines(), self.server.all_held());
        let live_set: BTreeSet<&Line> = live.iter().collect();
        assert_eq!(live.len(), live_set.len());
        let set: BTreeSet<Line> = held.iter().cloned().collect();
        assert_eq!(held.len(), set.len(), "a line twice in the history");
        let both: Vec<&Line> = set.iter().filter(|l| live_set.contains(l)).collect();
        assert!(both.is_empty(), "sent live and as history: {both:?}");
        let laptop: BTreeSet<Line> = set.into_iter().filter(|l| l.2.contains("Q2") || l.2.contains("AJ10")).collect();
        assert!(laptop.iter().all(|l| (4..9).contains(&(l.0 / DAY - D1 / DAY))), "{laptop:?}");
        laptop
    }
}

/// 03:00 of day `d`, when home listens.
fn at(d: u64) -> u64 {
    D1 + d * DAY + 3 * 3600
}

fn home(d: u64) -> String {
    rx(at(d), &format!("CQ Q0H{} FN42", letter(d))) + &rx(at(d) + 30, "CQ Q0HHH FN42")
}

fn laptop(d: u64) -> String {
    rx(at(d), &format!("CQ Q2L{} FN42", letter(d))) + &tx(at(d) + 9 * 3600 + 15, "CQ Q0RX AJ10") + &rx(at(d) + 9 * 3600 + 30, &format!("CQ Q2M{} FN42", letter(d)))
}

fn letter(d: u64) -> char {
    (b'A' + d as u8) as char
}

/// Every line of the laptop's on days 4 to 8.
fn whole_trip() -> BTreeSet<Line> {
    let l = |t: u64, m: String| (t, "20m".to_string(), m);
    (4..9).flat_map(|d| [l(at(d), format!("CQ Q2L{} FN42", letter(d))), l(at(d) + 9 * 3600 + 15, "CQ Q0RX AJ10".into()), l(at(d) + 9 * 3600 + 30, format!("CQ Q2M{} FN42", letter(d)))]).collect()
}

// Promise 1: both dates, in order, or nothing of the folder is read or sent.
#[test]
fn a_folder_without_both_dates_in_order_is_refused_and_nothing_of_it_is_read() {
    let mut t = Trip::new();
    t.live(LIVE_FROM);
    let dir = t.chosen.display().to_string();
    for (first, last) in [("", ""), (day(4).as_str(), ""), ("", day(8).as_str()), ("2026-02-30", day(8).as_str()), ("4 Nov", "8 Nov")] {
        assert_eq!(core::history_folder(&t.s.core, &dir, first, last), Err(words::NEED_DATES.to_string()), "{first} {last}");
    }
    assert_eq!(core::history_folder(&t.s.core, &dir, &day(8), &day(4)), Err(words::DATES_REVERSED.to_string()));
    assert_eq!(t.s.view().folder, "");
    t.press();
    assert!(t.proof().is_empty());
}

// Promises 2, 3 and 5: the proof test, home left on through the trip.
#[test]
fn a_trip_goes_whole_and_once_with_the_home_station_left_on() {
    let mut t = Trip::new();
    for d in LIVE_FROM..10 {
        t.live(d);
    }
    t.own_copy();
    t.choose(4, 8);
    t.press();
    assert_eq!(t.s.view().phase, "done", "{}", t.s.view().note);
    assert_eq!(t.proof(), whole_trip());
    // The usual files as before: day 1 only, up to where live began.
    let usual: Vec<Line> = t.server.all_held().into_iter().filter(|l| l.2.contains("Q0H")).collect();
    assert_eq!(usual.len(), 2, "{usual:?}");
    assert!(usual.iter().all(|l| l.0 / DAY - D1 / DAY == 1));
    // Pressed again, with the folder and without: nothing goes.
    let posts = t.server.posts();
    t.press();
    core::history_folder(&t.s.core, "", "", "").unwrap();
    t.press();
    assert_eq!(t.server.posts(), posts);
}

#[test]
fn a_trip_goes_whole_and_once_with_the_home_radio_off() {
    let mut t = Trip::new();
    for d in [2, 3, 9] {
        t.live(d);
    }
    t.own_copy();
    t.choose(4, 8);
    t.press();
    assert_eq!(t.proof(), whole_trip());
}

// The computer's own ALL.TXT erased, its copy in the folder: an hour sent live goes from no file.
#[test]
fn with_the_own_files_erased_no_line_sent_live_goes_again() {
    let mut t = Trip::new();
    for d in LIVE_FROM..10 {
        t.live(d);
    }
    t.own_copy();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(4, 8);
    t.press();
    let other_hours: BTreeSet<Line> = whole_trip().into_iter().filter(|l| l.0 % DAY != 3 * 3600).collect();
    assert_eq!(t.proof(), other_hours);
    assert!(t.s.view().line.contains("left out as sent when heard, or perhaps sent: 15."), "{}", t.s.view().line);
}

#[test]
fn a_batch_still_waiting_goes_live_later_and_not_as_history() {
    let mut t = Trip::new();
    for d in LIVE_FROM..10 {
        t.server.set_down(d >= 6);
        t.live(d);
    }
    assert!(!t.server.live_lines().iter().any(|l| l.0 / DAY == D1 / DAY + 6));
    t.server.set_down(false);
    t.own_copy();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(4, 8);
    t.press();
    // Now what waited goes, within the seven days.
    for k in 0..5 {
        core::heard_pass(&t.s.core, &t.server, at(9) + 5000 + 100 * k);
    }
    assert!(t.server.live_lines().iter().any(|l| l.0 / DAY == D1 / DAY + 6));
    t.proof();
}

// A trip on this very computer, the Companion closed: its lines are in the usual files, no hour
// of it was sent live, and they go. Lines from before the noting began do not.
#[test]
fn a_trip_logged_on_this_computer_with_the_companion_closed_goes() {
    let mut t = Trip::new();
    t.live(2);
    t.live(3);
    for d in 4..9 {
        append(&t.s.folder.join("ALL.TXT"), &laptop(d));
    }
    t.press();
    assert!(t.proof().is_empty());
    assert_eq!(t.s.view().note, words::note_not_sent_live(5));
    let usual = t.s.folder.display().to_string();
    core::history_folder(&t.s.core, &usual, &day(4), &day(8)).unwrap();
    t.press();
    assert_eq!(t.proof(), whole_trip());
}

#[test]
fn lines_in_the_usual_files_from_before_the_noting_began_do_not_go() {
    let t = Trip::new();
    for d in 4..9 {
        append(&t.s.folder.join("ALL.TXT"), &laptop(d));
    }
    // Live since day 2, by 0.5.1, which noted nothing.
    let mut v: serde_json::Value = serde_json::from_str(&fs::read_to_string(t.s.dir.join("config").join("settings.json")).unwrap()).unwrap();
    v["heard_from"] = at(2).into();
    fs::write(t.s.dir.join("config").join("settings.json"), v.to_string()).unwrap();
    let mut t = t;
    t.s.reopen();
    t.choose(4, 8);
    t.press();
    assert!(t.proof().is_empty());
}

// Promise 4: the note, and how it fails.

fn note_path(t: &Trip) -> PathBuf {
    t.s.dir.join("config").join("live-sent.jsonl")
}

/// The unit of 7.5 s that starts at `t`.
fn unit(t: u64) -> u64 {
    2 * t / 15
}

/// What the note at `path` says was sent, by band and unit, read here as its form is described.
fn units_in(path: &Path) -> BTreeSet<(String, u64)> {
    let mut out = BTreeSet::new();
    for line in fs::read_to_string(path).unwrap().lines() {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        for (kind, add) in [("sent", true), ("not_sent", false)] {
            for (band, runs) in v[kind].as_object().into_iter().flatten() {
                for run in runs.as_array().unwrap() {
                    for u in run[0].as_u64().unwrap()..=run[1].as_u64().unwrap() {
                        let key = (band.clone(), u);
                        if add { out.insert(key) } else { out.remove(&key) };
                    }
                }
            }
        }
    }
    out
}

/// The units of the minute `live` sends of each of `days`: three FT8 periods.
fn units_of(days: impl IntoIterator<Item = u64>) -> BTreeSet<(String, u64)> {
    days.into_iter().flat_map(|d| (0..6).map(move |k| ("20m".to_string(), unit(at(d)) + k))).collect()
}

/// The form of the file, which later versions must be able to read.
#[test]
fn what_is_sent_live_is_noted_beside_the_settings_and_survives_a_restart() {
    let mut t = Trip::new();
    t.live(2);
    t.live(3);
    let text = |t: &Trip| fs::read_to_string(note_path(t)).unwrap();
    let u = |d: u64| unit(at(d));
    // Begun as the first line was read.
    let head = format!("{{\"v\":1,\"from\":{},\"unsure_until\":0,\"sent\":", at(2) + 44);
    let line = |d: u64| format!("{{\"sent\":{{\"20m\":[[{},{}]]}}}}\n", u(d), u(d) + 5);
    assert_eq!(text(&t), format!("{head}{{}}}}\n{}{}", line(2), line(3)));
    t.s.reopen();
    t.reader = Reader::new(&t.s.dir.join("data"));
    t.live(4);
    assert_eq!(text(&t), format!("{head}{{}}}}\n{}{}{}", line(2), line(3), line(4)));
    t.server.says.store(403, std::sync::atomic::Ordering::Relaxed);
    t.live(5);
    assert!(text(&t).ends_with(&(line(5) + &line(5).replace("sent", "not_sent"))), "{}", text(&t));
    assert_eq!(units_in(&note_path(&t)), units_of(2..5));
}

/// Lost or damaged, every hour since live began counts as sent live, and the window says so:
/// the laptop's lines still go while the usual files show home's own.
#[test]
fn a_lost_or_damaged_note_counts_every_hour_as_sent_live_and_says_so() {
    let damages: [&dyn Fn(String) -> Option<String>; 8] = [
        &|_| None,
        &|_| Some(String::new()),
        &|_| Some("{\"v\":1,\"from\":".into()),
        &|text| Some(text.replacen("\"v\":1", "\"v\":2", 1)),
        // One line in the middle, that of day 5.
        &|text| Some(text.replacen(&unit(at(5)).to_string(), "x", 1)),
        &|text| Some(text.replacen(&format!("[{},", unit(at(5))), "[4294967295,", 1)),
        &|text| Some(text.replacen(&format!(",{}]", unit(at(5)) + 5), ",4294967296]", 1)),
        &|text| Some(text.replacen("\n{\"sent\"", "\n{\"other\"", 1)),
    ];
    for (damage, harm) in damages.iter().enumerate() {
        for erased in [false, true] {
            let mut t = Trip::new();
            for d in LIVE_FROM..10 {
                t.live(d);
            }
            t.own_copy();
            if erased {
                fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
            }
            let path = note_path(&t);
            let whole = fs::read_to_string(&path).unwrap();
            match harm(whole.clone()) {
                None => fs::remove_file(&path).unwrap(),
                Some(text) => {
                    assert_ne!(text, whole);
                    fs::write(&path, text).unwrap();
                }
            }
            t.s.reopen();
            t.choose(4, 8);
            t.press();
            assert_eq!(t.s.view().note, words::NOTE_HOURS_LOST);
            // The laptop's transmissions are among the lines left out: its locator is asked for.
            for row in t.s.view().locate {
                assert!(!erased && row.call == "Q0RX (from the folder)", "{row:?}");
                t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
            }
            t.press();
            let sent = t.proof();
            assert_eq!(sent.len(), if erased { 0 } else { 5 }, "{damage} {erased}: {sent:?}");
            assert_eq!(t.s.view().note, words::NOTE_HOURS_LOST);
        }
    }
}

fn blocked(t: &Trip) -> [PathBuf; 2] {
    [t.s.dir.join("config").join("live-sent.jsonl.new"), t.s.dir.join("data").join("live-sent-spare.jsonl.new")]
}

/// The note, there already, takes no more lines.
fn close_to_writing(t: &Trip) {
    let mut p = fs::metadata(note_path(t)).unwrap().permissions();
    p.set_readonly(true);
    fs::set_permissions(note_path(t), p).unwrap();
}

/// The note cannot be written where it belongs: it goes to a second file beside the outbox,
/// and live sending goes on at once. It is known after a restart, and when the note works
/// again it holds all.
#[test]
fn a_note_that_cannot_be_written_is_kept_in_a_second_place_and_live_goes_on() {
    let mut t = Trip::new();
    t.live(2);
    let [note, _] = blocked(&t);
    fs::create_dir(&note).unwrap();
    close_to_writing(&t);
    for d in 3..8 {
        t.live(d);
        t.s.reopen();
        t.reader = Reader::new(&t.s.dir.join("data"));
    }
    assert_eq!(t.server.live_lines().len(), 12);
    // The usual files gone: only the note tells what was sent.
    t.own_copy();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(4, 8);
    t.press();
    assert!(t.proof().iter().all(|l| l.0 % DAY != 3 * 3600 || l.0 / DAY == D1 / DAY + 8));
    assert_ne!(t.s.view().note, words::NOTE_HOURS_LOST, "nothing is unsure");
    fs::remove_dir(&note).unwrap();
    t.live(9);
    assert_eq!(units_in(&note_path(&t)), units_of((2..8).chain([9])));
    assert!(!t.s.dir.join("data").join("live-sent-spare.jsonl").exists());
}

/// Neither place can be written: live waits, but never longer than a day, however often the
/// program is started again meanwhile. What went then is noted at the next write that works.
#[test]
fn with_no_place_for_the_note_live_waits_a_day_at_most_also_over_restarts() {
    let mut t = Trip::new();
    t.live(2);
    let sent = t.server.live_lines().len();
    blocked(&t).iter().for_each(|path| fs::create_dir(path).unwrap());
    close_to_writing(&t);
    t.live(3);
    let note = t.s.core().view(at(3) + 300).heard.note;
    assert!(note.starts_with("Decodes not sent: the times they are from could not be noted"), "{note}");
    for hours in [6, 12, 18, 23] {
        t.s.reopen();
        core::heard_pass(&t.s.core, &t.server, at(3) + hours * 3600);
        assert_eq!(t.server.live_lines().len(), sent, "{hours} hours");
    }
    t.s.reopen();
    core::heard_pass(&t.s.core, &t.server, at(3) + DAY + 60);
    assert_eq!(t.server.live_lines().len(), 2 * sent);
    for path in blocked(&t) {
        fs::remove_dir(path).unwrap();
    }
    t.reader = Reader::new(&t.s.dir.join("data"));
    t.live(5);
    assert_eq!(units_in(&note_path(&t)), units_of([2, 3, 5]));
}

/// Several receivers fill the outbox in less than a day: it is sent then too, not dropped.
#[test]
fn with_no_place_for_the_note_a_full_outbox_goes_before_the_day_is_over() {
    let mut t = Trip::new();
    t.live(2);
    let sent = t.server.live_lines().len();
    blocked(&t).iter().for_each(|path| fs::create_dir(path).unwrap());
    close_to_writing(&t);
    let slot = |n: u64| format!(r#"{{"band":"20m","slots":[{{"t":{},"dec":[]}}]}}"#, at(3) + 15 * n);
    let outbox = t.s.dir.join("data").join("heard.jsonl");
    let fill = |n: u64| fs::write(&outbox, (0..n).map(|i| slot(i) + "\n").collect::<String>()).unwrap();
    let now = at(3) + 15 * 2000;
    let waiting = || fs::read_to_string(&outbox).unwrap().lines().count();
    fill(999);
    t.s.reopen();
    core::heard_pass(&t.s.core, &t.server, now);
    assert_eq!(waiting(), 999);
    fill(1000);
    t.s.reopen();
    core::heard_pass(&t.s.core, &t.server, now);
    assert!(waiting() < 1000);
    assert_eq!(t.server.live_lines().len(), sent);
}

/// The note is there but cannot be opened for a moment when the program starts: it is not lost,
/// and it is not written over.
#[cfg(unix)]
#[test]
fn a_note_that_cannot_be_opened_for_a_moment_is_read_later_and_not_written_over() {
    use std::os::unix::fs::PermissionsExt;
    let mut t = Trip::new();
    for d in 2..5 {
        t.live(d);
    }
    let path = note_path(&t);
    let mode = |m| fs::set_permissions(&path, fs::Permissions::from_mode(m)).unwrap();
    mode(0o000);
    if fs::read(&path).is_ok() {
        return; // Run as root: nothing is closed to it.
    }
    t.s.reopen();
    t.reader = Reader::new(&t.s.dir.join("data"));
    t.live(5);
    mode(0o644);
    assert_eq!(units_in(&path), units_of(2..5), "as it was");
    t.live(6);
    assert_eq!(units_in(&path), units_of(2..7));
    t.own_copy();
    t.choose(4, 8);
    t.press();
    assert_eq!(t.s.view().note, "");
}

/// Home (or the trip's own computer) hears one line a minute from `from`, for `minutes`.
fn hear(t: &mut Trip, from: u64, minutes: u64) -> BTreeSet<Line> {
    let found = t.s.found();
    let mut wrote = BTreeSet::new();
    // Started before the first period: one already running then is never sent live.
    t.s.core().poll_files(&mut t.reader, from - 5, &found);
    for m in 0..minutes {
        let slot = from + 60 * m;
        t.s.core().poll_files(&mut t.reader, slot + 1, &found);
        let l = |x: u64| (b'A' + (x % 26) as u8) as char;
        let msg = format!("CQ Q0A{}{} FN42", l(m / 26), l(m));
        append(&t.s.folder.join("ALL.TXT"), &rx(slot, &msg));
        wrote.insert((slot, "20m".to_string(), msg));
        t.s.core().poll_files(&mut t.reader, slot + 20, &found);
        t.s.core().tick(slot + 50);
        core::heard_pass(&t.s.core, &t.server, slot + 55);
    }
    wrote
}

/// The trip's own computer, the Companion left open, 40 hours without internet: more than it
/// keeps waiting. The line drops in the middle of an hour partly sent live. Back home, the rest
/// goes live and what was dropped goes from the folder: every line once.
#[test]
fn a_trip_with_the_companion_open_and_no_internet_goes_whole_and_once() {
    let mut t = Trip::new();
    // The noting began before the trip.
    t.live(2);
    let start = at(3) / 3600 * 3600 + 40 * 60;
    let mut wrote = hear(&mut t, start - 20 * 60, 20);
    t.server.set_down(true);
    // The computer is off at night: the program is started again, also within the first hour.
    let mut from = start;
    for minutes in [10, 14 * 60, 26 * 60 - 10] {
        wrote.extend(hear(&mut t, from, minutes));
        from += 60 * minutes;
        t.s.reopen();
        t.reader = Reader::new(&t.s.dir.join("data"));
    }
    t.server.set_down(false);
    for k in 0..400 {
        core::heard_pass(&t.s.core, &t.server, start + 2 * DAY + 61 * k);
    }
    let live: BTreeSet<Line> = t.server.live_lines().into_iter().collect();
    assert!(live.len() > 1900 && live.len() < 2200, "{}", live.len());
    core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(3), &day(8)).unwrap();
    t.press();
    for row in t.s.view().locate {
        t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
    }
    t.press();
    let held: BTreeSet<Line> = t.server.all_held().into_iter().filter(|l| l.0 >= start - 20 * 60).collect();
    assert_eq!(live.intersection(&held).count(), 0, "both ways");
    let arrived: BTreeSet<Line> = live.union(&held).cloned().collect();
    let missing: Vec<&Line> = wrote.difference(&arrived).collect();
    assert!(missing.is_empty(), "{} never sent, first {:?}", missing.len(), missing.first());
}

/// What a request that never left held is not noted, but what was noted for a request that did
/// leave stays, however often the next one fails to.
#[test]
fn what_never_left_comes_out_of_the_note_and_what_was_sent_stays() {
    let mut t = Trip::new();
    t.live(2);
    t.server.set_down(true);
    t.live(4);
    assert_eq!(units_in(&note_path(&t)), units_of([2]));
    t.server.set_down(false);
    t.server.deaf.store(true, std::sync::atomic::Ordering::Relaxed);
    core::heard_pass(&t.s.core, &t.server, at(4) + 4000);
    t.server.set_down(true);
    core::heard_pass(&t.s.core, &t.server, at(4) + 8000);
    assert_eq!(units_in(&note_path(&t)), units_of([2, 4]));
}

/// A reply lost is not "never left": the periods stay noted, and nothing of them goes again, also
/// when the batch is dropped later.
#[test]
fn a_live_reply_lost_keeps_its_periods_noted() {
    let mut t = Trip::new();
    // The noting began before the trip.
    t.live(2);
    t.server.deaf.store(true, std::sync::atomic::Ordering::Relaxed);
    t.live(4);
    t.s.reopen();
    t.server.deaf.store(false, std::sync::atomic::Ordering::Relaxed);
    t.server.set_down(true);
    // Eight days on, the batch is too old and is dropped.
    core::heard_pass(&t.s.core, &t.server, at(12));
    t.own_copy();
    t.choose(4, 8);
    t.press();
    t.proof();
    t.server.set_down(false);
    t.press();
    assert_eq!(t.proof(), whole_trip());
}

/// A folder gone or emptied when the button is pressed is said, never passed over as done.
#[test]
fn a_folder_gone_or_empty_at_the_press_is_said() {
    let t = Trip::new();
    t.choose(4, 8);
    let away = t.s.dir.join("pulled");
    fs::rename(&t.chosen, &away).unwrap();
    t.press();
    let path = t.chosen.display().to_string();
    assert_eq!((t.s.view().phase.as_str(), t.s.view().note), ("paused", words::no_folder(&path)));
    fs::create_dir(&t.chosen).unwrap();
    t.press();
    assert_eq!((t.s.view().phase.as_str(), t.s.view().note), ("paused", words::no_files_in(&path)));
    fs::remove_dir(&t.chosen).unwrap();
    fs::rename(&away, &t.chosen).unwrap();
    t.press();
    assert_eq!((t.s.view().phase.as_str(), t.proof()), ("done", whole_trip()));
}

/// The copy kept of a day sent from a folder goes 30 days after the day was last sent. The day is
/// then left as the server holds it.
#[test]
fn the_copy_of_a_trip_day_is_deleted_after_thirty_days() {
    let t = Trip::new();
    t.choose(4, 8);
    t.press();
    let copies = || fs::read_dir(t.s.dir.join("data").join("history-trips")).unwrap().count();
    assert_eq!(copies(), 5);
    core::forget_old_copies(&t.s.core, T0 + 30 * DAY - 1);
    assert_eq!(copies(), 5);
    // Day 5 is sent again with a line added: its thirty days begin again.
    append(&t.chosen.join("own").join("ALL.TXT"), &rx(at(5) + 60_000, "CQ Q2NEW FN42"));
    t.s.core().history_press().unwrap();
    let found = || t.s.found();
    core::history_pass(&t.s.core, &t.server, T0 + 10 * DAY, &found, &mut |_| {});
    core::forget_old_copies(&t.s.core, T0 + 30 * DAY);
    assert_eq!(copies(), 1);
    core::forget_old_copies(&t.s.core, T0 + 40 * DAY);
    assert_eq!(copies(), 0);
    let before = t.server.held("Q0RX/6");
    append(&t.chosen.join("own").join("ALL.TXT"), &rx(at(6) + 60_000, "CQ Q2NEW FN42"));
    t.press();
    assert_eq!(t.server.held("Q0RX/6"), before);
    assert_eq!(t.s.view().note, words::note_left_as_held(5));
}

/// A copy whose sending was never answered goes too, and the day still counts as perhaps held.
#[test]
fn a_copy_never_answered_for_is_deleted_and_the_day_is_not_sent_over() {
    let t = Trip::new();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(5, 5);
    t.server.set_down(true);
    t.press();
    core::forget_old_copies(&t.s.core, T0 + 30 * DAY);
    t.server.set_down(false);
    t.press();
    assert_eq!((t.server.posts(), t.s.view().note), (0, words::note_left_as_held(1)));
}

fn names(dir: &Path) -> BTreeSet<String> {
    fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect()
}

/// Looks at the copies now, and again after `days`.
fn forget_after(t: &Trip, days: u64) {
    core::forget_old_copies(&t.s.core, T0);
    core::forget_old_copies(&t.s.core, T0 + days * DAY);
}

/// Only a file this program makes is ever deleted: a plain file directly in its folder, named by
/// a callsign and a real date.
#[test]
fn only_copies_this_program_made_are_deleted() {
    let t = Trip::new();
    let copies = t.s.dir.join("data").join("history-trips");
    fs::create_dir_all(copies.join("Q0RX-2026-11-09.gz")).unwrap();
    let ours = ["Q0RX-2026-11-05.gz", "Q0RX-2026-11-06.new", "KH1_Q0DX-2026-11-05.gz"];
    let others = [
        "my notes of the trip.txt", "photo-of-the-antenna.jpg", "log-2026-11-05.adi", "short.gz", "notes",
        "Q0RX-2026-11-05 (1).gz", "Q0RX-2026-11-05.txt", "Q0RX-2026-11-05.gz.bak", "Q0RX-2026-11-05.GZ", "Q0RX-2026-11-05",
        "Q0RX-2026-02-30.gz", "Q0RX-2026-11-5.gz", "q0rx-2026-11-05.gz", "NOTES-2026-11-05.gz", "Q0RX/2026-11-05.gz", "-2026-11-05.gz",
    ];
    for name in ours.iter().chain(&others).filter(|n| !n.contains('/')) {
        fs::write(copies.join(name), "mine").unwrap();
    }
    forget_after(&t, 30);
    let left: BTreeSet<String> = others.iter().filter(|n| !n.contains('/')).map(|n| n.to_string()).chain(["Q0RX-2026-11-09.gz".to_string()]).collect();
    assert_eq!(names(&copies), left);
    let trips: Vec<String> = t.s.core().history_ledger().trips.keys().cloned().collect();
    assert_eq!(trips, ["KH1/Q0DX/2026-11-05", "Q0RX/2026-11-05", "Q0RX/2026-11-06"]);
}

/// Neither a link nor what it leads to is touched, and nothing at all where the folder is one.
#[cfg(unix)]
#[test]
fn a_linked_copy_or_folder_is_left_alone() {
    use std::os::unix::fs::symlink;
    let t = Trip::new();
    let (copies, other) = (t.s.dir.join("data").join("history-trips"), t.s.dir.join("elsewhere"));
    fs::create_dir_all(&copies).unwrap();
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("Q0RX-2026-11-05.gz"), "mine").unwrap();
    symlink(other.join("Q0RX-2026-11-05.gz"), copies.join("Q0RX-2026-11-05.gz")).unwrap();
    forget_after(&t, 30);
    assert_eq!((names(&copies).len(), names(&other).len()), (1, 1));
    fs::remove_dir_all(&copies).unwrap();
    symlink(&other, &copies).unwrap();
    forget_after(&t, 30);
    assert_eq!(names(&other).len(), 1);
}

/// A letter of two bytes anywhere in a name stops nothing.
#[test]
fn a_name_with_a_two_byte_letter_stops_nothing() {
    let t = Trip::new();
    let copies = t.s.dir.join("data").join("history-trips");
    fs::create_dir_all(&copies).unwrap();
    let whole = "Reise 123456789012.gz";
    for at in 0..=whole.len() {
        fs::write(copies.join(format!("{}\u{e9}{}", &whole[..at], &whole[at..])), "mine").unwrap();
    }
    let before = names(&copies);
    forget_after(&t, 30);
    assert_eq!(names(&copies), before);
    assert!(!t.s.core.is_poisoned());
}

/// A clock years behind deletes nothing. Years ahead, the copies go early: nothing is sent twice
/// for it. A time in the ledger that cannot be stops nothing.
#[test]
fn a_clock_years_wrong_deletes_copies_at_most() {
    for (clock, left) in [(DAY, 5), (T0 + 5 * 365 * DAY, 0), (u64::MAX, 0)] {
        let t = Trip::new();
        t.choose(4, 8);
        t.press();
        let held = t.server.all_held();
        core::forget_old_copies(&t.s.core, clock);
        assert_eq!(names(&t.s.dir.join("data").join("history-trips")).len(), left);
        t.press();
        assert_eq!(t.server.all_held(), held);
    }
    let mut t = Trip::new();
    t.choose(4, 8);
    t.press();
    let ledger = t.s.dir.join("data").join("history.json");
    let mut v: serde_json::Value = serde_json::from_str(&fs::read_to_string(&ledger).unwrap()).unwrap();
    let time = &mut v["copies"][format!("Q0RX/{}", day(5))];
    assert!(time.is_u64());
    *time = u64::MAX.into();
    fs::write(&ledger, v.to_string()).unwrap();
    t.s.reopen();
    core::forget_old_copies(&t.s.core, T0);
    assert!(!t.s.core.is_poisoned());
    assert_eq!(names(&t.s.dir.join("data").join("history-trips")).len(), 5);
}

/// A letter of two bytes at any place of a line stops neither the live reading nor the history.
#[test]
fn a_two_byte_letter_anywhere_in_a_line_stops_nothing() {
    let mut t = Trip::new();
    let lines = laptop(5) + "20261105_120000  14.074 MHz  FT8\n20261105_120015 -10  0.1 1500 ~ CQ Q2AAA FN42\n2026-11-05 12:00  14.074 MHz  FT8\n120015 -10  0.1 1500 ~  CQ Q2AAA FN42\n261105_120015  Transmitting 14.074 MHz  FT8:  CQ Q0RX AJ10\n";
    let mut text = String::new();
    for line in lines.lines() {
        for at in 0..=line.len() {
            text += &format!("{}\u{e9}{}\n", &line[..at], &line[at..]);
            text += &format!("{}\u{e9}{}\n", &line[..at], line.get(at + 2..).unwrap_or(""));
        }
    }
    let found: Vec<(Program, PathBuf)> = Program::ALL.map(|p| (p, t.s.folder.clone())).to_vec();
    t.s.core().poll_files(&mut t.reader, at(5) - 5, &found);
    for name in ["ALL.TXT", "202611_ALL.TXT"] {
        append(&t.s.folder.join(name), &text);
        append(&t.chosen.join("laptop").join(name), &text);
    }
    t.s.core().poll_files(&mut t.reader, at(5) + 5, &found);
    t.choose(4, 8);
    t.press();
    assert!(!t.s.core.is_poisoned());
    assert_eq!(t.s.view().phase, "done");
}

/// Twenty minutes sent, thirty not, all in one hour; the thirty are dropped for their age while
/// the program is off or on, and then go from the folder.
fn dropped_after(restarts: bool, mut away: impl FnMut(&Trip, bool)) {
    let mut t = Trip::new();
    t.live(2);
    let start = at(3) / 3600 * 3600;
    let mut wrote = hear(&mut t, start, 20);
    away(&t, true);
    wrote.extend(hear(&mut t, start + 1200, 30));
    for step in 0..2 {
        if restarts {
            t.s.reopen();
        }
        t.server.set_down(true);
        if step == 0 {
            core::heard_pass(&t.s.core, &t.server, start + 9 * DAY);
        }
    }
    away(&t, false);
    t.server.set_down(false);
    core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(3), &day(8)).unwrap();
    t.press();
    for row in t.s.view().locate {
        t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
    }
    t.press();
    let (live, held): (BTreeSet<Line>, BTreeSet<Line>) = (t.server.live_lines().into_iter().collect(), t.server.all_held().into_iter().collect());
    assert_eq!(live.intersection(&held).count(), 0, "both ways");
    let missing: Vec<&Line> = wrote.iter().filter(|l| !live.contains(*l) && !held.contains(*l)).collect();
    assert!(missing.is_empty(), "{} never sent, first {:?}", missing.len(), missing.first());
}

#[test]
fn what_was_dropped_is_known_after_a_restart() {
    for restarts in [false, true] {
        dropped_after(restarts, |t, away| t.server.set_down(away));
    }
}

/// The server refused for now (503, 429), or did not take it for a reason of its own that leaves
/// it waiting: what it did not take is not "perhaps sent", also after a restart.
#[test]
fn what_the_server_did_not_take_is_known_after_a_restart() {
    for status in [503, 429, 302, 401, 403, 404, 405, 408, 409] {
        for restarts in [false, true] {
            dropped_after(restarts, |t, away| t.server.says.store(if away { status } else { 0 }, std::sync::atomic::Ordering::Relaxed));
        }
    }
}

/// "Off" pressed between the note and the post: nothing left, so the period comes out again.
#[test]
fn switched_off_before_the_post_the_period_is_not_noted() {
    let mut t = Trip::new();
    t.live(2);
    let slot = format!(r#"{{"band":"20m","slots":[{{"t":{},"dec":[]}}]}}"#, at(3));
    append(&t.s.dir.join("data").join("heard.jsonl"), &(slot + "\n"));
    let request = t.s.core().heard_request(at(3) + 60).unwrap();
    assert!(units_in(&note_path(&t)).contains(&("20m".into(), unit(at(3)))));
    let off = Settings { send_heard: Some(false), ..t.s.core().settings().clone() };
    t.s.core().save_settings(off).unwrap();
    core::heard_send(&t.s.core, &t.server, at(3) + 60, request);
    assert_eq!(units_in(&note_path(&t)), units_of([2]));
}

/// Ten minutes of an hour posted, the replies lost; then what waits is dropped for its age, after a
/// restart or without. The folder may not send those lines again. `harm`: what happens in between.
fn posted_then_dropped(restart: bool, harm: impl Fn(&Trip)) {
    let mut t = Trip::new();
    t.live(2);
    let start = at(5) / 3600 * 3600;
    t.server.deaf.store(true, std::sync::atomic::Ordering::Relaxed);
    hear(&mut t, start, 10);
    t.server.deaf.store(false, std::sync::atomic::Ordering::Relaxed);
    let live: BTreeSet<Line> = t.server.live_lines().into_iter().collect();
    assert!(live.len() > 3, "{live:?}");
    harm(&t);
    if restart {
        t.s.reopen();
    }
    core::heard_pass(&t.s.core, &t.server, start + 9 * DAY);
    core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(4), &day(8)).unwrap();
    t.press();
    for row in t.s.view().locate {
        t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
    }
    t.press();
    assert_eq!(t.server.all_held().iter().filter(|l| live.contains(l)).count(), 0);
}

/// A reply that leaves the batch waiting says nothing of an earlier post whose reply was lost.
#[test]
fn a_refusal_that_keeps_the_batch_is_no_answer_for_an_earlier_post() {
    for status in [302, 401, 403, 404] {
        posted_then_dropped(status == 404, |t| {
            t.server.says.store(status, std::sync::atomic::Ordering::Relaxed);
            for k in 1..4 {
                core::heard_pass(&t.s.core, &t.server, at(5) + 3600 * k);
            }
            t.server.says.store(0, std::sync::atomic::Ordering::Relaxed);
        });
    }
}

/// With the real client: a redirect leaves the batch waiting, and noted as not taken.
#[test]
fn a_redirect_leaves_the_batch_waiting_and_not_perhaps_sent() {
    for (status, located) in [(302, true), (302, false), (307, true), (308, true)] {
        let (server, had) = support::redirecting(status, located);
        let t = Trip::new();
        t.s.set(|s| s.server = server);
        let slot = format!(r#"{{"band":"20m","slots":[{{"t":{},"dec":[]}}]}}"#, at(3)) + "\n";
        let waits = t.s.dir.join("data").join("heard.jsonl");
        append(&waits, &slot);
        core::heard_pass(&t.s.core, &osn_companion::http::Ureq::default(), at(3) + 60);
        assert_eq!(had.lock().unwrap().len(), 1, "{status}");
        assert_eq!(fs::read_to_string(&waits).unwrap(), slot, "{status}");
        assert_eq!(units_in(&note_path(&t)), BTreeSet::new(), "{status}");
    }
}

/// Five minutes posted, the replies lost; then refused with ten more, all in one hour, and dropped:
/// for their age, or as "Send what my radio decodes" is turned off and on. The ten go from the
/// folder, the five do not.
#[test]
fn a_refusal_takes_back_only_what_its_own_request_added() {
    use std::sync::atomic::Ordering::Relaxed;
    for (status, restart, switch) in [(403, false, false), (403, true, false), (403, false, true), (403, true, true), (503, false, true)] {
        let mut t = Trip::new();
        t.live(2);
        let start = at(5) / 3600 * 3600;
        t.server.deaf.store(true, Relaxed);
        let mut wrote = hear(&mut t, start, 5);
        t.server.deaf.store(false, Relaxed);
        t.server.says.store(status, Relaxed);
        wrote.extend(hear(&mut t, start + 300, 10));
        if switch {
            t.s.set(|s| s.send_heard = Some(false));
            t.s.set(|s| s.send_heard = Some(true));
        }
        if restart {
            t.s.reopen();
        }
        core::heard_pass(&t.s.core, &t.server, start + 9 * DAY);
        t.server.says.store(0, Relaxed);
        core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(4), &day(8)).unwrap();
        t.press();
        for row in t.s.view().locate {
            t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
        }
        t.press();
        let (live, held): (BTreeSet<Line>, BTreeSet<Line>) = (t.server.live_lines().into_iter().collect(), t.server.all_held().into_iter().collect());
        assert!(live.len() > 3, "{live:?}");
        assert_eq!(live.intersection(&held).count(), 0, "both ways");
        let missing: Vec<&Line> = wrote.iter().filter(|l| !live.contains(*l) && !held.contains(*l)).collect();
        assert!(missing.is_empty(), "{status}, switched {switch}: {} never sent, first {:?}", missing.len(), missing.first());
    }
}

/// One period read in two parts, the second after its batch was made, with something in between that
/// starts a new reader: `Split` gives the parts and sends what waits.
struct Split {
    t: Trip,
    slot: u64,
}

impl Split {
    fn new() -> Split {
        let mut t = Trip::new();
        t.live(2);
        let (slot, found) = (at(5) / 3600 * 3600 + 600, t.s.found());
        t.s.core().poll_files(&mut t.reader, slot - 5, &found);
        Split { t, slot }
    }

    /// The line `msg` of the period `after` seconds on, read and made into a batch at `now` seconds.
    fn read(&mut self, after: u64, msg: &str, now: u64) {
        let found = self.t.s.found();
        self.t.s.core().poll_files(&mut self.t.reader, self.slot + now - 2, &found);
        append(&self.t.s.folder.join("ALL.TXT"), &rx(self.slot + after, msg));
        self.t.s.core().poll_files(&mut self.t.reader, self.slot + now - 1, &found);
        self.t.s.core().tick(self.slot + now);
    }

    fn off_and_on(&self) {
        for on in [false, true] {
            self.t.s.set(|s| s.send_heard = Some(on));
        }
    }

    /// Sends what waits, answered with `status`; 0 for taken.
    fn send(&self, now: u64, status: u16) {
        self.t.server.says.store(status, std::sync::atomic::Ordering::Relaxed);
        core::heard_pass(&self.t.s.core, &self.t.server, self.slot + now);
        self.t.server.says.store(0, std::sync::atomic::Ordering::Relaxed);
    }

    fn folder(&self) {
        core::history_folder(&self.t.s.core, self.t.s.folder.to_str().unwrap(), &day(4), &day(8)).unwrap();
        self.t.press();
        for row in self.t.s.view().locate {
            self.t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
        }
        self.t.press();
    }

    /// How often `msg` went live, and from the folder.
    fn sent(&self, msg: &str) -> (usize, usize) {
        let count = |lines: Vec<Line>| lines.iter().filter(|l| l.2 == msg).count();
        (count(self.t.server.live_lines()), count(self.t.server.all_held()))
    }
}

const FIRST: &str = "CQ Q0AAA FN42";
const LATE: &str = "CQ Q0BBB FN42";

/// The first part deleted unsent by "off", the late line sent live after "on": the folder does not
/// send it again.
#[test]
fn a_late_line_sent_live_of_a_period_deleted_by_off_does_not_go_twice() {
    let mut p = Split::new();
    p.read(0, FIRST, 50);
    p.send(55, 403);
    p.off_and_on();
    p.read(0, LATE, 60);
    p.send(3600, 0);
    p.folder();
    assert_eq!(p.sent(LATE), (1, 0));
}

/// The same, with the folder sent while the late line still waits to go live.
#[test]
fn a_late_line_waiting_to_go_live_is_not_taken_from_the_folder() {
    let mut p = Split::new();
    p.read(0, FIRST, 50);
    p.send(55, 403);
    p.off_and_on();
    p.read(0, LATE, 60);
    p.folder();
    p.send(3600, 0);
    assert_eq!(p.sent(LATE), (1, 0));
}

/// The other way round: the first part taken live, the late line refused and then dropped, by "off"
/// or for its age. The first part does not go again from the folder.
#[test]
fn a_period_sent_live_in_part_is_never_listed_as_unsent() {
    for (restart, aged) in [(false, false), (false, true), (true, false), (true, true)] {
        let mut p = Split::new();
        p.read(0, FIRST, 50);
        p.send(55, 0);
        if restart {
            p.t.s.reopen();
        } else {
            p.off_and_on();
        }
        p.read(0, LATE, 60);
        p.send(3600, 403);
        if aged {
            p.send(9 * DAY, 403);
        } else {
            p.off_and_on();
        }
        p.folder();
        assert_eq!(p.sent(FIRST), (1, 0), "restart {restart}, aged {aged}");
    }
}

/// A server that takes what is on 20m and holds the rest back for a limit.
struct Only20m<'a>(&'a Server);

impl Http for Only20m<'_> {
    fn post_json(&self, url: &str, body: &str) -> Result<Reply, NoReply> {
        let v: serde_json::Value = serde_json::from_str(body).unwrap();
        let (taken, held): (Vec<_>, Vec<_>) = v["batches"].as_array().unwrap().iter().enumerate().partition(|(_, b)| b["band"] == "20m");
        let taken: Vec<_> = taken.into_iter().map(|(_, b)| b).collect();
        self.0.post_json(url, &serde_json::json!({ "batches": taken }).to_string())?;
        let refused: Vec<_> = held.iter().map(|(i, _)| serde_json::json!({ "i": i, "why": "limit: 4 bands at once" })).collect();
        Ok(Reply { status: 429, body: serde_json::json!({ "refused": refused }).to_string(), retry_after: None })
    }
    fn post_gzip(&self, _: &str, _: &str, _: &[u8]) -> Result<Reply, String> {
        unreachable!()
    }
}

/// One request holds a period on 20m, taken, and the same on 40m, held back. The late line of the first
/// is then refused and dropped: the first part does not go again. The one on 40m is known as unsent,
/// also when 20m has gone on for twenty minutes.
#[test]
fn of_a_request_taken_in_part_only_what_waits_counts_as_unsent() {
    for goes_on in [false, true] {
        let mut p = Split::new();
        p.read(0, FIRST, 50);
        let other = format!(r#"{{"band":"40m","slots":[{{"t":{},"dec":[]}}]}}"#, p.slot);
        append(&p.t.s.dir.join("data").join("heard.jsonl"), &(other + "\n"));
        core::heard_pass(&p.t.s.core, &Only20m(&p.t.server), p.slot + 55);
        if goes_on {
            p.read(1200, "CQ Q0CCC FN42", 1250);
            core::heard_pass(&p.t.s.core, &Only20m(&p.t.server), p.slot + 1255);
            p.off_and_on();
        } else {
            p.off_and_on();
            p.read(0, LATE, 60);
            p.send(3600, 403);
            p.off_and_on();
        }
        let noted = units_in(&note_path(&p.t));
        assert!(noted.contains(&("20m".into(), unit(p.slot))) && !noted.iter().any(|(band, _)| band == "40m"), "goes on: {goes_on}, {noted:?}");
        p.folder();
        assert_eq!(p.sent(FIRST), (1, 0));
    }
}

/// The clock was twenty minutes ahead and is put right: a period comes a second time, and that part is
/// refused and dropped. What went live under the same time does not go again.
#[test]
fn a_period_stamped_twice_as_the_clock_was_set_back_does_not_go_twice() {
    let mut p = Split::new();
    p.read(0, FIRST, 50);
    p.send(55, 0);
    p.read(1200, "CQ Q0CCC FN42", 1250);
    p.send(1255, 0);
    p.t.s.reopen();
    p.read(0, LATE, 50);
    p.send(55, 403);
    p.off_and_on();
    p.folder();
    assert_eq!(p.sent(FIRST), (1, 0));
}

/// Deleted by "off" while its hour had nothing sent, and then the hour goes on: what was deleted goes
/// from the folder, also when older batches are dropped in between.
#[test]
fn what_off_deletes_of_an_hour_not_yet_sent_goes_from_the_folder() {
    let mut p = Split::new();
    p.read(0, FIRST, 50);
    p.t.server.set_down(true);
    p.send(55, 0);
    p.t.server.set_down(false);
    p.off_and_on();
    let old = format!(r#"{{"band":"20m","slots":[{{"t":{},"dec":[]}}]}}"#, p.slot - 8 * DAY);
    append(&p.t.s.dir.join("data").join("heard.jsonl"), &(old + "\n"));
    p.read(300, LATE, 360);
    p.send(3600, 0);
    p.folder();
    assert_eq!((p.sent(FIRST), p.sent(LATE)), ((0, 1), (1, 0)));
}

/// The switch turned, the program closed and opened, and any answer, at any moment, with a late line in
/// every period: none goes both ways.
#[test]
fn whatever_the_switch_and_the_server_do_no_line_goes_both_ways() {
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    let mut r = move |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    for round in 0..15 {
        let mut p = Split::new();
        for m in 0..60 {
            for (msg, now) in [("CQ Q0A", 50), ("CQ Q0B", 56)] {
                let l = |x: u64| (b'A' + (x % 26) as u8) as char;
                p.read(60 * m, &format!("{msg}{}{} FN42", l(m / 26), l(m)), 60 * m + now);
                match r(16) {
                    0 | 1 => p.off_and_on(),
                    2 => p.t.s.reopen(),
                    _ => {}
                }
                p.t.server.set_down(r(6) == 0);
                p.t.server.deaf.store(r(6) == 0, std::sync::atomic::Ordering::Relaxed);
                p.send(60 * m + now + 1, [0, 0, 0, 403, 503, 429, 500][r(7) as usize]);
            }
        }
        p.t.server.set_down(false);
        p.t.server.deaf.store(false, std::sync::atomic::Ordering::Relaxed);
        p.folder();
        if r(2) == 0 {
            p.send(2 * DAY, 0);
        } else {
            p.send(9 * DAY, 0);
        }
        p.folder();
        let live: BTreeSet<Line> = p.t.server.live_lines().into_iter().collect();
        let held: BTreeSet<Line> = p.t.server.all_held().into_iter().collect();
        assert!(live.len() > 10 && held.len() > 3, "round {round}: {} live, {} held", live.len(), held.len());
        assert_eq!(live.intersection(&held).next(), None, "round {round}");
    }
}

/// A failure of the server's own (500, 502) does not say whether it took the batch: dropped for its
/// age later, it is left out of the history.
#[test]
fn what_a_failing_server_may_have_taken_is_left_out() {
    for status in [500, 502] {
        let mut t = Trip::new();
        t.live(2);
        let start = at(5) / 3600 * 3600;
        t.server.says.store(status, std::sync::atomic::Ordering::Relaxed);
        let wrote = hear(&mut t, start, 10);
        t.server.says.store(0, std::sync::atomic::Ordering::Relaxed);
        core::heard_pass(&t.s.core, &t.server, start + 9 * DAY);
        core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(4), &day(8)).unwrap();
        t.press();
        for row in t.s.view().locate {
            t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
        }
        t.press();
        let held: BTreeSet<Line> = t.server.all_held().into_iter().collect();
        // The first line was in the first request; those no request carried go.
        let left_out: Vec<&Line> = wrote.difference(&held).collect();
        assert!(left_out.contains(&wrote.first().unwrap()) && left_out.len() < 10, "{status}: {left_out:?}");
    }
}

/// The note was lost, and then a part of an hour is dropped for its age and the rest sent:
/// whether the server had that part before is not known, so it is left out, not sent as "never
/// sent".
#[test]
fn what_was_dropped_after_the_note_was_lost_is_left_out() {
    let mut t = Trip::new();
    t.live(2);
    let start = at(5) / 3600 * 3600;
    t.server.deaf.store(true, std::sync::atomic::Ordering::Relaxed);
    hear(&mut t, start, 40);
    t.server.deaf.store(false, std::sync::atomic::Ordering::Relaxed);
    fs::write(note_path(&t), "damaged").unwrap();
    t.s.reopen();
    // The oldest twenty minutes are too old by now.
    for k in 0..5 {
        core::heard_pass(&t.s.core, &t.server, start + 7 * DAY - 3600 + 1200 + 61 * k);
    }
    core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(4), &day(8)).unwrap();
    t.press();
    for row in t.s.view().locate {
        t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
    }
    t.press();
    let live: BTreeSet<Line> = t.server.live_lines().into_iter().collect();
    assert_eq!(t.server.all_held().iter().filter(|l| live.contains(l)).count(), 0);
}

/// On all the time, the note stays small: periods in a row are kept as the first and the last, and
/// the whole is written again after a day of lines. Where a request holds nothing new, nothing is
/// written.
#[test]
fn the_note_stays_small_and_is_written_only_when_something_is_new() {
    let mut t = Trip::new();
    t.live(2);
    let start = at(3) / 3600 * 3600;
    hear(&mut t, start, 1500);
    let text = fs::read_to_string(note_path(&t)).unwrap();
    let head: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
    // Day 2, and the day since.
    assert_eq!(head["sent"]["20m"].as_array().unwrap().len(), 2, "{head}");
    assert!(text.lines().count() < 100 && text.len() < 6000, "{} lines, {} bytes", text.lines().count(), text.len());
    let units: BTreeSet<u64> = units_in(&note_path(&t)).into_iter().map(|(_, u)| u).filter(|u| *u >= unit(start)).collect();
    assert!(units.len() > 1498 * 8 && units.last().unwrap() - units.first().unwrap() + 1 == units.len() as u64, "without a gap");
    // One batch again and again, its replies lost: noted once.
    t.server.deaf.store(true, std::sync::atomic::Ordering::Relaxed);
    append(&t.s.dir.join("data").join("heard.jsonl"), &(format!(r#"{{"band":"20m","slots":[{{"t":{},"dec":[]}}]}}"#, start + 2 * DAY) + "\n"));
    core::heard_pass(&t.s.core, &t.server, start + 2 * DAY + 60);
    let old = std::time::SystemTime::UNIX_EPOCH;
    fs::File::options().write(true).open(note_path(&t)).unwrap().set_modified(old).unwrap();
    let posts = || t.server.live.lock().unwrap().len();
    let before = posts();
    core::heard_pass(&t.s.core, &t.server, start + 2 * DAY + 7200);
    assert_eq!((posts(), fs::metadata(note_path(&t)).unwrap().modified().unwrap()), (before + 1, old));
}

/// The note cannot be written anywhere for a day and a half, with several receivers: every batch
/// goes live all the same.
#[test]
fn with_no_place_for_the_note_no_batch_of_several_receivers_is_lost() {
    for receivers in [2, 8] {
        let mut t = Trip::new();
        t.live(2);
        let sent = t.server.live_lines().len() as u64;
        blocked(&t).iter().for_each(|path| fs::create_dir(path).unwrap());
        close_to_writing(&t);
        let outbox = t.s.dir.join("data").join("heard.jsonl");
        let minutes = 36 * 60;
        for m in 0..minutes {
            let slot = at(3) + 60 * m;
            append(&outbox, &(0..receivers).map(|r| format!("{{\"band\":\"{}m\",\"slots\":[{{\"t\":{slot},\"dec\":[{{\"msg\":\"CQ\"}}]}}]}}\n", 10 + r)).collect::<String>());
            core::heard_pass(&t.s.core, &t.server, slot + 55);
        }
        for k in 0..1500 {
            core::heard_pass(&t.s.core, &t.server, at(3) + 36 * 3600 + DAY + 61 * k);
        }
        assert_eq!(t.server.live_lines().len() as u64 - sent, receivers * minutes, "{receivers} receivers");
    }
}

/// A copy cut in the middle of its last line: the stump is not sent as a message.
#[test]
fn the_last_line_of_a_copy_without_its_end_is_dropped() {
    let t = Trip::new();
    let whole = laptop(5);
    fs::write(t.chosen.join("laptop").join("ALL.TXT"), &whole[..whole.len() - 4]).unwrap();
    t.choose(4, 8);
    t.press();
    assert_eq!(t.server.held("Q0RX/5").len(), 2, "{:?}", t.server.held("Q0RX/5"));
}

/// The last hour before the press is left for a later one: live may be about to send it.
#[test]
fn the_last_hour_before_the_press_is_left_for_later() {
    let t = Trip::new();
    let lines = tx(T0 - 5400, "CQ Q0RX AJ10") + &rx(T0 - 3660, "CQ Q2OLD FN42") + &rx(T0 - 1800, "CQ Q2NEW FN42");
    fs::write(t.chosen.join("laptop").join("ALL.TXT"), lines).unwrap();
    t.choose(29, 30);
    t.press();
    let sent: Vec<String> = t.server.all_held().into_iter().map(|l| l.2).filter(|m| m.contains("Q2")).collect();
    assert_eq!(sent, ["CQ Q2OLD FN42"]);
}

/// By the ledger: a split day that grew goes in another number of parts; one stopped part-way
/// goes on in the same.
#[test]
fn a_split_day_goes_on_in_the_same_parts_and_grows_into_others() {
    let mut lines: Vec<String> = (0..400).map(|i| format!(r#"{{"n":{i},"pad":"{}"}}"#, "x".repeat(i % 37))).collect();
    let cap = history::pack(&lines, usize::MAX).unwrap()[0].gz.len() * 2 / 3;
    let first = history::pack(&lines, cap).unwrap();
    assert_eq!(first.len(), 2);
    let mut ledger = history::Ledger::default();
    for p in &first {
        ledger.done.insert(format!("Q0RX/2026-11-08.{}of2", p.part), p.hash.clone());
    }
    let again = |lines: &[String]| history::pack_unless(lines, cap, &|p| ledger.split_so("Q0RX/2026-11-08", p)).unwrap();
    assert_eq!(again(&lines), first);
    lines.push(r#"{"n":400}"#.into());
    assert_eq!(history::pack(&lines, cap).unwrap().len(), 2);
    assert_eq!(again(&lines).len(), 3);
}

/// A folder on a dead network path can take long to look at: the core is not held meanwhile.
#[test]
fn the_folder_is_looked_at_without_holding_the_core() {
    let s = Station::new();
    let held = s.core();
    let (done, answer) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let core = &s.core;
        scope.spawn(move || done.send(core::history_folder(core, "/no/such/folder", &day(4), &day(8))).unwrap());
        let got = answer.recv_timeout(std::time::Duration::from_secs(10));
        drop(held);
        assert_eq!(got, Ok(Err(words::no_folder("/no/such/folder"))));
    });
}

#[test]
fn a_trip_longer_than_a_year_is_refused() {
    let t = Trip::new();
    let dir = t.chosen.display().to_string();
    assert_eq!(core::history_folder(&t.s.core, &dir, "2025-01-01", "2026-01-02"), Err(words::TRIP_TOO_LONG.to_string()));
    assert_eq!(core::history_folder(&t.s.core, &dir, "2025-01-01", "2026-01-01"), Ok(()));
}

// Promise 6 and the days sent again. The server keeps the longer of two versions of a day,
// whatever they hold, so the Companion makes sure a longer one holds all of the shorter.
#[test]
fn a_day_sent_before_keeps_every_line_when_the_folder_adds_to_it() {
    let t = Trip::new();
    // Day 5 by 0.5.1, from the usual files; then the trip's.
    append(&t.s.folder.join("ALL.TXT"), &home(5));
    t.press();
    let before = t.server.held("Q0RX/5");
    assert_eq!(before.len(), 2);
    t.choose(4, 8);
    t.press();
    let after: BTreeSet<Line> = t.server.held("Q0RX/5").into_iter().collect();
    assert!(before.iter().all(|l| after.contains(l)) && after.len() == 5, "{after:?}");
    // Then another laptop's files alone, longer than all of that: still nothing is lost.
    let second = t.s.dir.join("second");
    fs::create_dir(&second).unwrap();
    append(&second.join("ALL.TXT"), &(tx(at(5) + 7200, "CQ Q0RX AJ10") + &(1..60).map(|k| rx(at(5) + 7200 + 30 * k, "CQ Q2XYZ FN42")).collect::<String>()));
    core::history_folder(&t.s.core, second.to_str().unwrap(), &day(4), &day(8)).unwrap();
    t.press();
    let last: BTreeSet<Line> = t.server.held("Q0RX/5").into_iter().collect();
    assert!(after.is_subset(&last) && last.len() == 65, "{}", last.len());
}

/// What the server holds cannot be shown to be in the new version (here the usual files it came
/// from are gone): the day is not sent, and the window says so.
#[test]
fn a_day_sent_before_from_files_now_gone_is_left_as_it_is() {
    let t = Trip::new();
    append(&t.s.folder.join("ALL.TXT"), &home(5));
    t.press();
    let before = t.server.held("Q0RX/5");
    fs::write(t.s.folder.join("ALL.TXT"), home(1)).unwrap();
    t.choose(4, 8);
    t.press();
    assert_eq!(t.server.held("Q0RX/5"), before);
    assert_eq!(t.server.held("Q0RX/6").len(), 3, "the other days go");
    assert_eq!(t.s.view().note, words::note_left_as_held(1));
    // Shortened rather than gone: the server says it holds a longer one, and it is left too.
    fs::write(t.s.folder.join("ALL.TXT"), home(1) + &rx(at(5), "CQ Q0HF FN42")).unwrap();
    t.press();
    assert_eq!(t.server.held("Q0RX/5"), before);
}

// Promise 3: a day the folder does not touch is sent byte for byte as without it, and home's
// lines on a day it does touch keep home's locator.
#[test]
fn the_usual_files_go_as_before_beside_a_folder() {
    let run = |folder: bool| {
        let t = Trip::new();
        append(&t.s.folder.join("ALL.TXT"), &(home(2) + &home(5)));
        if folder {
            t.choose(4, 8);
        }
        t.press();
        let posted = t.server.posted.lock().unwrap().clone();
        posted
    };
    let (without, with) = (run(false), run(true));
    assert_eq!(with[..2], without[..2]);
    let day5: Vec<&String> = with.iter().filter(|p| p.contains("Q2LF")).collect();
    assert_eq!(day5.len(), 1);
    for b in parsed(day5[0]) {
        assert_eq!(b["me"], if lines_of(std::slice::from_ref(&b)).iter().any(|l| l.2.contains("Q0H")) { "EN52" } else { "AJ10" });
    }
}

/// With "Send contact outcomes" off, a day that was sent with what I sent is not sent again.
#[test]
fn a_day_kept_with_my_transmissions_is_not_sent_again_while_outcomes_are_off() {
    let t = Trip::new();
    t.choose(4, 8);
    t.press();
    t.s.set(|s| s.send_outcomes = false);
    append(&t.chosen.join("laptop").join("ALL.TXT"), &rx(at(9) + 40_000, "CQ Q2NEW FN42"));
    fs::write(t.chosen.join("own").join("ALL.TXT"), rx(at(5) + 60, "CQ Q2NEW FN42")).unwrap();
    let posts = t.server.posts();
    t.press();
    assert!(t.server.posted.lock().unwrap()[posts..].iter().all(|p| !p.contains("\"msg\":\"CQ Q0RX AJ10\"")));
    assert_eq!(t.s.view().note, words::note_left_as_held(1));
}

/// A split day is never sent again with the number of parts held, but with one more: the server
/// compares part by part, and could keep some of each.
#[test]
fn a_day_split_before_is_split_another_way_when_it_grows() {
    let lines: Vec<String> = (0..400).map(|i| format!(r#"{{"n":{i},"pad":"{}"}}"#, "x".repeat(i % 37))).collect();
    let cap = history::pack(&lines, usize::MAX).unwrap()[0].gz.len() / 2;
    let n = history::pack(&lines, cap).unwrap().len();
    let other = history::pack_unless(&lines, cap, &|p| p[0].of as usize == n).unwrap();
    assert_eq!(other.len(), n + 1);
}

/// A slot whose only line the usual files hold too is not said to be silent in the folder.
#[test]
fn a_slot_whose_line_is_left_out_is_not_sent_as_silent() {
    let t = Trip::new();
    append(&t.s.folder.join("ALL.TXT"), &rx(at(5) + 15, "CQ Q0HF FN42"));
    let lines = tx(at(5) - 15, "CQ Q0RX AJ10") + &rx(at(5), "CQ Q2NEW FN42") + &rx(at(5) + 15, "CQ Q0HF FN42") + &rx(at(5) + 45, "CQ Q2NEW FN42");
    fs::write(t.chosen.join("laptop").join("ALL.TXT"), lines).unwrap();
    t.choose(5, 5);
    t.press();
    let day5 = t.server.posted.lock().unwrap().last().unwrap().clone();
    let empty: Vec<u64> = parsed(&day5).iter().filter(|b| b["me"] == "AJ10").flat_map(|b| b["slots"].as_array().unwrap().clone()).filter(|s| s["dec"] == serde_json::json!([])).map(|s| s["t"].as_f64().unwrap() as u64).collect();
    assert_eq!(empty, [at(5) + 30], "{day5}");
}

/// A reply lost: the server took a trip's day, this program does not know it. The next press,
/// with more in the folder, still holds all of it.
#[test]
fn a_trip_day_whose_reply_was_lost_loses_nothing_when_more_is_added() {
    struct Deaf(Server);
    impl Http for Deaf {
        fn post_json(&self, u: &str, b: &str) -> Result<Reply, NoReply> {
            self.0.post_json(u, b)
        }
        fn post_gzip(&self, u: &str, k: &str, b: &[u8]) -> Result<Reply, String> {
            let _ = self.0.post_gzip(u, k, b);
            Err("timed out".into())
        }
    }
    let mut t = Trip::new();
    t.choose(5, 5);
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    let deaf = Deaf(std::mem::take(&mut t.server));
    t.s.core().history_press().unwrap();
    let found = || t.s.found();
    core::history_pass(&t.s.core, &deaf, T0, &found, &mut |_| {});
    t.server = deaf.0;
    let before: BTreeSet<Line> = t.server.held("Q0RX/5").into_iter().collect();
    assert_eq!(before.len(), 3);
    // The laptop's copy is replaced by another file, longer than what went.
    fs::write(t.chosen.join("laptop").join("ALL.TXT"), (1..60).map(|k| rx(at(5) + 7200 + 30 * k, "CQ Q2XYZ FN42")).collect::<String>() + &tx(at(5) + 9000 + 15, "CQ Q0RX AJ10")).unwrap();
    t.press();
    let after: BTreeSet<Line> = t.server.held("Q0RX/5").into_iter().collect();
    assert!(before.is_subset(&after) && after.len() == 63, "{}", after.len());
}

/// The usual files hold a version of a day this program did not send as it is now (an earlier
/// version's): it goes first, as it would without the folder, and then the trip's lines.
#[test]
fn a_day_that_grew_since_it_was_sent_goes_first_and_the_trip_after_it() {
    let t = Trip::new();
    append(&t.s.folder.join("ALL.TXT"), &home(5));
    t.press();
    append(&t.s.folder.join("ALL.TXT"), &rx(at(5) + 60, "CQ Q0HNEW FN42"));
    t.choose(4, 8);
    t.press();
    assert_eq!(t.server.held("Q0RX/5").len(), 6);
    assert_eq!(t.s.view().note, "");
}

/// The file erased in the middle of an hour sent live: its first hour is not whole, so nothing
/// of it goes from the folder's copy.
#[test]
fn an_hour_the_own_file_was_erased_in_is_not_taken() {
    let mut t = Trip::new();
    for d in LIVE_FROM..10 {
        t.live(d);
        if d == 5 {
            t.own_copy();
            fs::write(t.s.folder.join("ALL.TXT"), rx(at(5) + 1800, "CQ Q0HAF FN42")).unwrap();
        }
    }
    t.choose(5, 5);
    t.press();
    assert!(t.proof().iter().all(|l| l.0 % DAY != 3 * 3600));
}

/// 0.5.1 kept a shorter version as if the server had taken it. From now on the ledger says so.
#[test]
fn a_version_the_server_did_not_take_is_never_taken_for_what_it_holds() {
    let t = Trip::new();
    append(&t.s.folder.join("ALL.TXT"), &home(5));
    t.press();
    fs::write(t.s.folder.join("ALL.TXT"), home(1) + &rx(at(5), "CQ Q0HF FN42")).unwrap();
    t.press();
    let before = t.server.held("Q0RX/5");
    assert_eq!(before.len(), 2);
    t.choose(5, 5);
    t.press();
    assert_eq!(t.server.held("Q0RX/5"), before);
    assert_eq!(t.s.view().note, words::note_left_as_held(1));
}

/// A batch that waits and was never tried: it is not noted yet, but it counts.
#[test]
fn a_batch_waiting_and_never_tried_does_not_go_as_history() {
    let mut t = Trip::new();
    t.live(2);
    let found = t.s.found();
    t.s.core().poll_files(&mut t.reader, at(5) - 5, &found);
    append(&t.s.folder.join("ALL.TXT"), &home(5));
    t.s.core().poll_files(&mut t.reader, at(5) + 44, &found);
    t.s.core().tick(at(5) + 200);
    t.own_copy();
    t.choose(5, 5);
    t.press();
    assert_eq!(t.server.held("Q0RX/5").len(), 3, "the laptop's");
    core::heard_pass(&t.s.core, &t.server, at(5) + 5000);
    assert!(t.server.live_lines().iter().any(|l| l.0 / DAY == D1 / DAY + 5));
    t.proof();
}

/// Lines from before live began that the folder and the usual files both hold go once.
#[test]
fn a_copy_of_the_usual_files_in_the_folder_adds_nothing_to_them() {
    let t = Trip::new();
    append(&t.s.folder.join("ALL.TXT"), &(home(4) + &home(5)));
    t.own_copy();
    t.choose(4, 8);
    t.press();
    assert_eq!(t.proof(), whole_trip());
    assert_eq!(t.server.held("Q0RX/5").len(), 5);
}

/// Decision 282: the unit is the period and its band, not the hour. Of one hour on one band, ten
/// minutes went live, ten were heard with the switch off, ten more went live: the folder gives
/// exactly the ten.
#[test]
fn periods_never_sent_go_from_the_folder_in_an_hour_others_were_sent_in() {
    let mut t = Trip::new();
    t.live(2);
    let start = at(5) / 3600 * 3600;
    hear(&mut t, start, 10);
    // What waits goes first.
    core::heard_pass(&t.s.core, &t.server, start + 700);
    t.s.set(|s| s.send_heard = Some(false));
    let off = hear(&mut t, start + 720, 10);
    t.s.set(|s| s.send_heard = Some(true));
    hear(&mut t, start + 1380, 10);
    for k in 0..3 {
        core::heard_pass(&t.s.core, &t.server, start + 3600 + 100 * k);
    }
    for restart in [false, true] {
        if restart {
            t.s.reopen();
        }
        core::history_folder(&t.s.core, t.s.folder.to_str().unwrap(), &day(4), &day(8)).unwrap();
        t.press();
        for row in t.s.view().locate {
            t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
        }
        t.press();
        let live: BTreeSet<Line> = t.server.live_lines().into_iter().collect();
        let held: BTreeSet<Line> = t.server.all_held().into_iter().filter(|l| l.0 >= start).collect();
        assert_eq!(live.intersection(&held).next(), None);
        assert!(off.is_subset(&held), "{} of {}", held.len(), off.len());
    }
}

/// FT8 and FT4 on one band, one after the other, and another band at the same time: each period is
/// known by itself.
#[test]
fn ft4_periods_are_noted_one_by_one_also_beside_ft8_and_by_band() {
    let mut t = Trip::new();
    t.live(2);
    let (start, waits) = (at(5), t.s.dir.join("data").join("heard.jsonl"));
    let batch = |mode: &str, slots: &str| format!(r#"{{"band":"20m","mode":"{mode}","slots":[{slots}]}}"#) + "\n";
    append(&waits, &batch("FT8", &format!(r#"{{"t":{},"dec":[]}},{{"t":{start},"dec":[]}}"#, start - 15)));
    append(&waits, &batch("FT4", &format!(r#"{{"t":{}.5,"dec":[]}},{{"t":{},"dec":[]}}"#, start + 22, start + 60)));
    core::heard_pass(&t.s.core, &t.server, start + 120);
    let heard = |after: u64, mode: &str| format!("{}    14.074 Rx {mode}    -12  0.1 1234 CQ Q0A{}{mode} FN42\n", stamp(start + after), (b'A' + (after / 7) as u8) as char);
    let sent = [heard(0, "FT8"), heard(22, "FT4"), heard(60, "FT4")];
    let on_40m = heard(0, "FT8").replace("   14.074", "    7.074").replace("Q0A", "Q0B");
    let others = [on_40m, heard(15, "FT4"), heard(30, "FT8"), heard(52, "FT4"), heard(67, "FT4"), heard(75, "FT8")];
    fs::write(t.chosen.join("laptop").join("ALL.TXT"), sent.concat() + &others.concat() + &tx(start + 600, "CQ Q0RX AJ10")).unwrap();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(5, 5);
    t.press();
    let held: BTreeSet<(u64, String)> = t.server.held("Q0RX/5").into_iter().map(|l| (l.0 - start, l.1)).collect();
    let on = |band: &str, times: &[u64]| times.iter().map(|k| (*k, band.to_string())).collect::<Vec<_>>();
    assert_eq!(held, on("20m", &[15, 30, 52, 67, 75, 600]).into_iter().chain(on("40m", &[0])).collect());
}

/// A period taken live, twenty minutes offline, then the clock set back twenty minutes and the same
/// period stamped again: that part is refused and dropped. The first part does not go again.
#[test]
fn a_clock_set_back_after_a_time_offline_sends_nothing_twice() {
    for restart in [false, true] {
        let mut p = Split::new();
        p.read(0, FIRST, 50);
        p.send(55, 0);
        p.t.server.set_down(true);
        p.read(1200, "CQ Q0CCC FN42", 1250);
        p.send(1255, 0);
        p.t.server.set_down(false);
        p.t.s.reopen();
        p.read(0, LATE, 50);
        p.send(55, 403);
        p.off_and_on();
        if restart {
            p.t.s.reopen();
        }
        p.folder();
        assert_eq!((p.sent(FIRST), p.sent("CQ Q0CCC FN42")), ((1, 0), (0, 1)));
    }
}

/// The program stops with the line of a request part-written, at every byte: that request never
/// went. All noted before stays known, nothing is taken for lost, and what waits goes live once.
#[test]
fn a_stop_part_way_through_the_note_sends_nothing_twice_and_loses_nothing() {
    let (mut cut, mut more) = (0, true);
    while more {
        let mut t = Trip::new();
        t.live(2);
        t.live(4);
        let before = fs::read(note_path(&t)).unwrap();
        // Day 5 is read, noted, and never posted.
        let found = t.s.found();
        t.s.core().poll_files(&mut t.reader, at(5) - 5, &found);
        append(&t.s.folder.join("ALL.TXT"), &home(5));
        t.s.core().poll_files(&mut t.reader, at(5) + 44, &found);
        t.s.core().tick(at(5) + 200);
        assert!(t.s.core().heard_request(at(5) + 201).is_some());
        let after = fs::read(note_path(&t)).unwrap();
        assert!(after.starts_with(&before) && after.len() > before.len());
        fs::write(note_path(&t), &after[..before.len() + cut]).unwrap();
        more = before.len() + cut < after.len();
        // A whole write cut off leaves its new file behind.
        fs::write(t.s.dir.join("config").join("live-sent.jsonl.new"), "{\"v\":1,\"fr").unwrap();
        t.s.reopen();
        t.own_copy();
        fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
        t.choose(4, 8);
        t.press();
        assert_eq!(t.s.view().note, "", "cut {cut}");
        core::heard_pass(&t.s.core, &t.server, at(5) + 5000);
        t.s.reopen();
        t.choose(4, 8);
        t.press();
        t.proof();
        assert_eq!(t.server.live_lines().len(), 6, "cut {cut}");
        assert_eq!(units_in(&note_path(&t)), units_of([2, 4, 5]), "cut {cut}");
        cut += 1;
    }
    assert!(cut > 30, "{cut}");
}

/// The note could not be opened when the program started, and is read again while a request is under
/// way. A refusal of that request takes out nothing an earlier one, read only now, had noted.
#[cfg(unix)]
#[test]
fn a_note_read_again_during_a_request_keeps_all_it_held() {
    use std::os::unix::fs::PermissionsExt;
    let mut p = Split::new();
    p.read(0, FIRST, 50);
    p.send(55, 0);
    let path = note_path(&p.t);
    let mode = |m| fs::set_permissions(&path, fs::Permissions::from_mode(m)).unwrap();
    mode(0o000);
    if fs::read(&path).is_ok() {
        return; // Run as root: nothing is closed to it.
    }
    p.t.s.reopen();
    p.read(0, LATE, 60);
    let request = p.t.s.core().heard_request(p.slot + 3600).unwrap();
    mode(0o644);
    p.folder();
    p.t.server.says.store(403, std::sync::atomic::Ordering::Relaxed);
    core::heard_send(&p.t.s.core, &p.t.server, p.slot + 3600, request);
    p.off_and_on();
    p.folder();
    assert_eq!(p.sent(FIRST), (1, 0));
}

/// WSJT-X on another computer, heard over UDP from `at(5)` for a minute, and its file brought here
/// later: what of `file` goes from the folder, as seconds after `at(5)` and band. `refused`: the
/// server took nothing live, and the switch was then turned off and on.
fn over_udp_then_the_file(datagrams: &[(u64, Vec<u8>)], file: &str, refused: bool) -> Vec<(u64, String)> {
    let mut t = Trip::new();
    let start = at(5);
    for (after, bytes) in datagrams {
        t.s.core().datagram(start + after, bytes);
    }
    t.server.says.store(if refused { 403 } else { 0 }, std::sync::atomic::Ordering::Relaxed);
    for after in [100, 170, 240] {
        t.s.core().tick(start + after);
        core::heard_pass(&t.s.core, &t.server, start + after + 1);
    }
    assert_eq!(t.server.live.lock().unwrap().is_empty(), refused);
    if refused {
        for on in [false, true] {
            t.s.set(|s| s.send_heard = Some(on));
        }
    }
    t.live(6);
    fs::write(t.chosen.join("laptop").join("ALL.TXT"), file.to_string() + &tx(start + 600, "CQ Q0RX AJ10")).unwrap();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(5, 5);
    t.press();
    let mut held: Vec<(u64, String)> = t.server.held("Q0RX/5").into_iter().map(|l| (l.0 - start, l.1)).collect();
    assert_eq!(held.pop(), Some((600, "20m".to_string())));
    held
}

/// The dial turned from 20m to 40m ten seconds into a period: over UDP its decodes come with 40m, and
/// WSJT-X 2.6 and 2.7 write them to ALL.TXT with 20m. They do not go again, also when nothing was
/// heard here before that period. Another band a period later does go: that is another receiver.
#[test]
fn a_period_in_which_the_dial_was_turned_is_not_sent_again_under_the_band_before() {
    use support::wsjtx::{decode, status, StatusFields};
    let of_day = |after: u64| ((at(5) + after) % DAY) as u32;
    let says = |after: u64, dial_hz: u64, decoding: bool| (after, status(StatusFields { dial_hz, decoding, ..Default::default() }));
    let datagrams = [
        says(12, 14_074_000, true),
        (14, decode(of_day(0), -12, "CQ Q0AAA FN42")),
        says(25, 7_074_000, false),
        says(27, 7_074_000, true),
        (29, decode(of_day(15), -12, "CQ Q0BBB FN42")),
        says(42, 7_074_000, true),
        (44, decode(of_day(30), -12, "CQ Q0CCC FN42")),
    ];
    let start = at(5);
    let file = rx(start, "CQ Q0AAA FN42") + &rx(start + 15, "CQ Q0BBB FN42") + &rx(start + 30, "CQ Q0EEE FN42");
    let on = |after: u64| (after, "20m".to_string());
    assert_eq!(over_udp_then_the_file(&datagrams, &file, false), [on(30)]);
    assert_eq!(over_udp_then_the_file(&datagrams[2..], &file, false), [on(0), on(30)]);
    assert_eq!(over_udp_then_the_file(&datagrams, &file, true), [on(0), on(15), on(30)]);
    // To 40m as a period ends, and back ten seconds into the next, which the file has with 40m.
    let back = [
        says(12, 14_074_000, true),
        says(14, 7_074_000, true),
        says(25, 14_074_000, false),
        says(27, 14_074_000, true),
        (29, decode(of_day(15), -12, "CQ Q0BBB FN42")),
    ];
    let file = rx(start + 15, "CQ Q0BBB FN42").replace("   14.074", "    7.074");
    assert_eq!(over_udp_then_the_file(&back, &file, false), []);
}

/// This computer's clock two seconds behind the other's: over UDP a transmission is placed one period
/// early. It does not go again under its own time, and the period after it does go.
#[test]
fn a_transmission_placed_a_period_early_by_a_slow_clock_is_not_sent_again() {
    use support::wsjtx::{status, StatusFields};
    let sending = status(StatusFields { dial_hz: 14_074_000, transmitting: true, tx_message: Some("CQ Q0RX AJ10"), ..Default::default() });
    let file = tx(at(5) + 15, "CQ Q0RX AJ10") + &rx(at(5) + 30, "CQ Q0AAA FN42");
    let on = |after: u64| (after, "20m".to_string());
    assert_eq!(over_udp_then_the_file(&[(13, sending.clone())], &file, false), [on(30)]);
    assert_eq!(over_udp_then_the_file(&[(13, sending)], &file, true), [on(15), on(30)]);
}

fn spare_path(t: &Trip) -> PathBuf {
    t.s.dir.join("data").join("live-sent-spare.jsonl")
}

/// Started again, the usual files emptied and home's own among the trip's, days 4 to 8 are sent:
/// nothing goes twice, and the window says the note is lost.
fn nothing_twice_and_said(t: &mut Trip) {
    t.s.reopen();
    t.own_copy();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(4, 8);
    t.press();
    for row in t.s.view().locate {
        t.s.core().history_locate(&row.call, "", &row.from, &row.to, "AJ10").unwrap();
    }
    t.press();
    t.proof();
    assert_eq!(t.s.view().note, words::NOTE_HOURS_LOST);
}

/// The note gone and a second file there, which need not hold all: one that could not be removed is
/// old, and one written while the note could not be opened lacks what that held.
#[test]
fn a_lost_note_is_lost_although_a_second_file_is_there() {
    let mut t = Trip::new();
    t.live(2);
    fs::copy(note_path(&t), spare_path(&t)).unwrap();
    for d in 3..7 {
        t.live(d);
    }
    assert!(spare_path(&t).exists());
    fs::remove_file(note_path(&t)).unwrap();
    nothing_twice_and_said(&mut t);
}

#[cfg(unix)]
fn closed(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
    fs::read(path).is_err() // Not when run as root: nothing is closed to it.
}

#[cfg(unix)]
#[test]
fn a_second_file_written_while_the_note_was_closed_does_not_stand_for_it() {
    let mut t = Trip::new();
    for d in 2..6 {
        t.live(d);
    }
    if !closed(&note_path(&t)) {
        return;
    }
    t.s.reopen();
    t.reader = Reader::new(&t.s.dir.join("data"));
    t.live(6);
    assert!(spare_path(&t).exists());
    fs::remove_file(note_path(&t)).unwrap();
    nothing_twice_and_said(&mut t);
}

/// The note, or the second file that alone holds the last days, cannot be opened as the button is
/// pressed: anything may have been sent.
#[cfg(unix)]
#[test]
fn a_file_of_the_note_closed_at_the_press_counts_all_as_perhaps_sent() {
    for second in [false, true] {
        let mut t = Trip::new();
        t.live(2);
        if second {
            fs::create_dir(&blocked(&t)[0]).unwrap();
            close_to_writing(&t);
        }
        for d in 3..7 {
            t.live(d);
        }
        assert_eq!(spare_path(&t).exists(), second);
        if !closed(&if second { spare_path(&t) } else { note_path(&t) }) {
            return;
        }
        nothing_twice_and_said(&mut t);
    }
}

/// A station on for days without a break is one run in the note: each of its days was sent live.
#[test]
fn every_day_of_a_run_over_several_days_counts_as_sent_live() {
    let dir = Dir::new("days");
    let mut note = LiveSent::open(dir.path(), dir.path(), None);
    let first = D1 / DAY + 3;
    let slots: Vec<String> = (0..3 * DAY / 15).map(|k| format!(r#"{{"t":{},"dec":[]}}"#, first * DAY + 15 * k)).collect();
    note.note(first * DAY, &[format!(r#"{{"band":"20m","mode":"FT8","slots":[{}]}}"#, slots.join(","))]).unwrap();
    let hours: BTreeSet<u64> = (first..first + 4).map(|d| d * 24 + 5).collect();
    assert_eq!(history::days_not_live(&hours, &note.noted(), T0), BTreeSet::from([first + 3]));
}

/// Two files, of which either may know of the later loss.
#[test]
fn of_the_two_files_the_later_loss_counts() {
    for (main, spare) in [(at(5), 0), (0, at(5)), (at(4), at(5)), (at(5), at(4))] {
        let dir = Dir::new("losses");
        for (name, until) in [("live-sent.jsonl", main), ("live-sent-spare.jsonl", spare)] {
            fs::write(dir.path().join(name), format!("{{\"v\":1,\"from\":{},\"unsure_until\":{until},\"sent\":{{}}}}\n", at(2))).unwrap();
        }
        let mut note = LiveSent::open(dir.path(), dir.path(), Some(at(2)));
        assert_eq!(note.noted().unsure_until, at(5), "{main} {spare}");
    }
}

/// Days 2 to 4 sent live and noted, then day 5 by 0.5.1, which notes nothing and drops from the
/// settings what it does not know.
fn day_5_sent_by_0_5_1() -> Trip {
    let mut t = Trip::new();
    for d in 2..5 {
        t.live(d);
    }
    let noted = fs::read(note_path(&t)).unwrap();
    t.live(5);
    fs::write(note_path(&t), noted).unwrap();
    let path = t.s.dir.join("config").join("settings.json");
    let mut settings: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert!(settings.as_object_mut().unwrap().remove("hours_from").is_some());
    fs::write(&path, settings.to_string()).unwrap();
    t
}

/// The program updated, back to 0.5.1 and updated again: what 0.5.1 sent is not in the note, so all
/// before now counts as perhaps sent.
#[test]
fn what_0_5_1_sent_after_the_note_began_is_not_sent_again() {
    nothing_twice_and_said(&mut day_5_sent_by_0_5_1());
}

/// The same with a note that cannot be opened as the program starts, and can be later.
#[cfg(unix)]
#[test]
fn what_0_5_1_sent_is_not_sent_again_also_when_the_note_opens_late() {
    use std::os::unix::fs::PermissionsExt;
    let mut t = day_5_sent_by_0_5_1();
    if !closed(&note_path(&t)) {
        return;
    }
    t.s.reopen();
    fs::set_permissions(note_path(&t), fs::Permissions::from_mode(0o644)).unwrap();
    t.own_copy();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(3, 8);
    t.press();
    t.proof();
    assert_eq!(t.s.view().note, words::NOTE_HOURS_LOST);
}

/// A note without its setting, as 0.5.1 leaves it or a first start stopped between the two: unsure
/// only until live is noted again. Then the setting is back, and a restart makes nothing unsure.
#[test]
fn a_note_without_its_setting_is_unsure_until_live_goes_on_and_no_longer() {
    let mut t = day_5_sent_by_0_5_1();
    let whole = |t: &Trip| fs::read_to_string(note_path(t)).unwrap();
    let head = |t: &Trip| serde_json::from_str::<serde_json::Value>(whole(t).lines().next().unwrap()).unwrap();
    let from = head(&t)["from"].clone();
    let mut until = None;
    for d in [7, 9] {
        t.s.reopen();
        t.reader = Reader::new(&t.s.dir.join("data"));
        t.live(d);
        assert_eq!(t.s.core().settings().hours_from, from.as_u64());
        let now = head(&t)["unsure_until"].as_u64().unwrap();
        assert!((at(7) - 5..=at(7) + 201).contains(&now), "{now}");
        assert_eq!(*until.get_or_insert(now), now, "day {d}");
        assert!(!whole(&t).contains(&u64::MAX.to_string()));
    }
    t.own_copy();
    fs::write(t.s.folder.join("ALL.TXT"), "").unwrap();
    t.choose(3, 8);
    t.press();
    assert_eq!(t.proof(), whole_trip().into_iter().filter(|l| l.0 > at(7) + 60).collect());
}

/// Days 5 and 6 sent live, then the settings lost and the first screen passed again; `goes_on`:
/// day 7 is heard after that.
fn settings_lost(goes_on: bool) -> Trip {
    let mut t = Trip::new();
    t.live(5);
    t.live(6);
    fs::remove_file(t.s.dir.join("config").join("settings.json")).unwrap();
    t.s.reopen();
    t.s.core().answer_first_run_heard(false, true).unwrap();
    if goes_on {
        t.reader = Reader::new(&t.s.dir.join("data"));
        t.live(7);
    }
    t
}

/// The settings lost, and with them when live sending began: the note still says it. Of a folder all
/// goes from before that, and what is heard after live went on.
#[test]
fn with_the_settings_lost_nothing_sent_live_goes_from_a_folder() {
    for goes_on in [false, true] {
        let mut t = settings_lost(goes_on);
        nothing_twice_and_said(&mut t);
        let goes = |l: &Line| l.0 < at(5) || goes_on && l.0 > at(7) + 60;
        assert_eq!(t.proof(), whole_trip().into_iter().filter(goes).collect(), "goes on: {goes_on}");
    }
}

/// The usual files stop where live sending first began then too.
#[test]
fn with_the_settings_lost_the_usual_files_stop_where_live_first_began() {
    for goes_on in [false, true] {
        let t = settings_lost(goes_on);
        t.press();
        t.proof();
        let days: BTreeSet<u64> = t.server.all_held().iter().map(|l| (l.0 - D1) / DAY).collect();
        assert_eq!(days, BTreeSet::from([1]), "goes on: {goes_on}");
    }
}
