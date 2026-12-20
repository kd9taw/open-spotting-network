//! WSJT-X's and JTDX's files as the main source, UDP beside them (owner, 2026-12-09).
//! Each fact has one authority: while ALL.TXT grows here, the files feed the rules and UDP
//! gives only "alive" and the station picked; without the files, UDP feeds them as before.
//! Nothing is read before the first screen is passed, nothing stamped before that moment is
//! used, and no socket is opened by default. Files are temporary ones, never the real folders.
mod support;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use osn_companion::core::Core;
use osn_companion::files::{Program, Reader};
use osn_companion::settings::Settings;
use osn_wsjtx::ProgramSettings;
use support::wsjtx::{decode, qso_logged, status, StatusFields};
use support::{empty_score_reply, tx, Dir, T0};

/// `yyMMdd_hhmmss` as WSJT-X stamps a line, and `yyyyMMdd`, `hhmmss`.
fn stamp(t: u64) -> (String, String, String) {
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
    let hms = format!("{:02}{:02}{:02}", s / 3600, s % 3600 / 60, s % 60);
    (format!("{:02}{m:02}{d:02}_{hms}", y % 100), format!("{y:04}{m:02}{d:02}"), hms)
}

fn append(path: &Path, text: &str) {
    OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
}

struct Station {
    _dir: Dir,
    dir: PathBuf,
    core: Core,
    reader: Reader,
    folder: PathBuf,
}

impl Station {
    /// A Companion past its first screen, sending, with WSJT-X's folder at `folder` (an empty
    /// ALL.TXT in it) and WSJT-X.ini giving my callsign and locator.
    fn new() -> Station {
        let mut s = Station::unanswered();
        s.core.answer_first_run(false).unwrap();
        s
    }

    fn unanswered() -> Station {
        let dir = Dir::new("sources");
        let path = dir.path().to_path_buf();
        let mut core = Core::open(&path.join("config"), &path.join("data")).unwrap();
        let settings = Settings { server: "https://osn.example".into(), ..core.settings().clone() };
        core.save_settings(settings).unwrap();
        let folder = path.join("WSJT-X");
        fs::create_dir_all(&folder).unwrap();
        append(&folder.join("ALL.TXT"), "");
        core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("W9XYZ".into()), my_grid: Some("EN52wa".into()), ..Default::default() }));
        let reader = Reader::new(&path.join("data"));
        Station { _dir: dir, dir: path, core, reader, folder }
    }

    fn poll(&mut self, now: u64) {
        let found = [(Program::Wsjtx, self.folder.clone())];
        self.core.poll_files(&mut self.reader, now, &found);
    }

    fn all(&self, text: &str) {
        append(&self.folder.join("ALL.TXT"), text);
    }

    fn rows(&self, now: u64) -> Vec<String> {
        self.core.view(now).rows.into_iter().map(|r| r.call).collect()
    }
}

fn rx(slot_start: u64, snr: i32, message: &str) -> String {
    format!("{}    14.074 Rx FT8    {snr:>4}  0.1 1234 {message}\n", stamp(slot_start).0)
}

fn tx_line(t: u64, message: &str) -> String {
    format!("{}    14.074 Tx FT8       0  0.0 1500 {message}\n", stamp(t).0)
}

fn adif(time_off: u64, call: &str) -> String {
    let (_, date, time) = stamp(time_off);
    format!("<call:{}>{call} <mode:3>FT8 <qso_date_off:8>{date} <time_off:6>{time} <band:3>20m <freq:9>14.074000 <eor>\n", call.len())
}

// Consent and restarts.

#[test]
fn nothing_is_read_before_the_first_screen_is_passed_and_reading_starts_then() {
    let mut s = Station::unanswered();
    s.all(&rx(T0, -12, "CQ EARLY FN42"));
    s.poll(T0 + 14);
    s.all(&rx(T0 + 15, -12, "CQ EARLY2 FN42"));
    s.poll(T0 + 29);
    assert_eq!(s.core.view(T0 + 30).station, None);
    assert!(s.rows(T0 + 30).is_empty());
    assert_eq!(s.core.settings().files_from, None);

    s.core.answer_first_run(false).unwrap();
    s.poll(T0 + 30);
    assert_eq!(s.core.settings().files_from, Some(T0 + 30), "the moment is stored");
    assert!(s.rows(T0 + 31).is_empty(), "what was written before is never read");
    // A line written now but stamped before the first screen was passed is not used either.
    s.all(&rx(T0 + 15, -12, "CQ EARLY3 FN42"));
    s.all(&rx(T0 + 30, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 44);
    assert_eq!(s.rows(T0 + 44), ["K1ABC"]);
}

#[test]
fn the_consent_moment_is_kept_and_the_window_cannot_change_it() {
    let mut s = Station::new();
    s.poll(T0);
    let mut from_window = s.core.settings().clone();
    from_window.files_from = None;
    from_window.show_scores = false;
    s.core.save_settings(from_window).unwrap();
    assert_eq!(s.core.settings().files_from, Some(T0));
    let again = Core::open(&s.dir.join("config"), &s.dir.join("data")).unwrap();
    assert_eq!(again.settings().files_from, Some(T0));
}

// The clock behind the consent moment (option A of the owner's choice, 2026-12-20): the
// window says why nothing is read, and changes nothing.

const AHEAD: &str = "When the Companion first started reading, this computer's clock said 2026-12-04 16:05 UTC. The Companion reads nothing WSJT-X or JTDX wrote before that moment, so nothing is read or sent until then.";

/// A Companion whose moment was stored at 2026-12-04 16:05 UTC (`T0 + 300`).
fn passed_at_t0_plus_300() -> Station {
    let mut s = Station::new();
    s.poll(T0 + 300);
    assert_eq!(s.core.settings().files_from, Some(T0 + 300));
    s
}

#[test]
fn a_clock_behind_the_consent_moment_is_said_in_the_listener_line_and_the_strip() {
    let s = passed_at_t0_plus_300();
    for now in [T0 + 300 - 86_400, T0 + 300 - 121] {
        let view = s.core.view(now);
        assert!(!view.listener.ok, "shown in full at {now}");
        assert_eq!(view.listener.text, AHEAD, "at {now}");
        assert!(view.not_reading, "the strip says \"Not reading yet\" at {now}");
    }
}

#[test]
fn no_clock_message_within_two_minutes_of_the_moment_nor_before_the_first_screen() {
    let s = passed_at_t0_plus_300();
    for now in [T0 + 300 - 120, T0 + 300 - 1] {
        let view = s.core.view(now);
        assert_ne!(view.listener.text, AHEAD, "at {now}");
        assert!(!view.not_reading, "at {now}");
    }
    // Before the first screen: no moment yet, and one left in the file is not spoken of.
    let s = Station::unanswered();
    assert!(!s.core.view(T0).not_reading);
    let dir = Dir::new("clock-unanswered");
    let config = dir.path().join("config");
    let left = Settings { first_run_seen: false, send_outcomes: true, files_from: Some(T0 + 86_400), ..Settings::default() };
    fs::create_dir_all(&config).unwrap();
    left.save(&config.join("settings.json")).unwrap();
    let core = Core::open(&config, &dir.path().join("data")).unwrap();
    assert!(!core.settings().first_run_seen);
    let view = core.view(T0);
    assert_ne!(view.listener.text, AHEAD);
    assert!(!view.not_reading);
}

#[test]
fn the_clock_message_clears_once_the_clock_reaches_the_moment() {
    let mut s = passed_at_t0_plus_300();
    assert!(s.core.view(T0 + 300 - 3_600).not_reading);
    s.all(&rx(T0 + 300, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 314);
    let view = s.core.view(T0 + 314);
    assert!(!view.not_reading);
    assert_ne!(view.listener.text, AHEAD);
    assert_eq!(s.rows(T0 + 314), ["K1ABC"]);
}

#[test]
fn the_clock_message_moves_no_moment_and_reads_nothing_early() {
    let mut s = passed_at_t0_plus_300();
    // The clock an hour behind: shown, polled, saved from the window, restarted.
    let behind = T0 + 300 - 3_600;
    s.all(&rx(behind, -12, "CQ EARLY FN42"));
    s.poll(behind + 14);
    assert!(s.core.view(behind + 14).not_reading);
    assert!(s.rows(behind + 14).is_empty(), "nothing stamped before the moment is used");
    let from_window = s.core.settings().clone();
    s.core.save_settings(Settings { files_from: Some(behind), ..from_window }).unwrap();
    assert_eq!(s.core.settings().files_from, Some(T0 + 300));
    let again = Core::open(&s.dir.join("config"), &s.dir.join("data")).unwrap();
    assert_eq!(again.settings().files_from, Some(T0 + 300));
}

#[test]
fn no_clock_message_while_udp_is_what_is_read() {
    // WSJT-X on another computer, or an ALL.TXT that does not grow: UDP is never held back by
    // the moment, so the window must not say that nothing is read (review 1).
    let mut s = Station::new();
    s.core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("Q0OLD".into()), my_grid: Some("EN52".into()), ..Default::default() }));
    let t = T0 + 600;
    s.poll(t + 86_400);
    assert_eq!(s.core.settings().files_from, Some(t + 86_400), "the moment is a day ahead");
    s.core.score_done(t - 60, empty_score_reply());
    for now in t - 60..t + 120 {
        s.poll(now);
        let datagrams: Vec<Vec<u8>> = match now as i64 - t as i64 {
            -45 => vec![status(StatusFields::default())],
            14 => vec![decode((t % 86_400) as u32, -12, "CQ K1ABC FN42")],
            15 => vec![tx("K1ABC W9XYZ EN52", true)],
            28 => vec![tx("K1ABC W9XYZ EN52", false)],
            45 => vec![tx("K1ABC W9XYZ EN52", true)],
            58 => vec![tx("K1ABC W9XYZ EN52", false)],
            _ => vec![],
        };
        for d in datagrams {
            s.core.datagram(now, &d);
        }
        if now >= t + 14 {
            let view = s.core.view(now);
            assert!(!view.not_reading, "the strip does not say \"Not reading yet\" at {now}");
            assert!(!view.listener.text.starts_with("When the Companion first started reading"), "at {now}: {}", view.listener.text);
        }
    }
    s.core.tick(t + 2000);
    let outbox = fs::read_to_string(s.dir.join("data").join("outbox.jsonl")).unwrap_or_default();
    assert!(outbox.contains(r#""call":"W9XYZ""#), "UDP was read and its record made: {outbox}");
}

#[test]
fn the_clock_message_stays_when_the_files_are_read_beside_udp() {
    // WSJT-X on this computer, sending UDP too: its lines are read and dropped below the
    // moment, so the files are the source being held back.
    let mut s = passed_at_t0_plus_300();
    let behind = T0 + 300 - 3_600;
    s.core.datagram(behind, &status(StatusFields::default()));
    s.all(&rx(behind, -12, "CQ EARLY FN42"));
    s.poll(behind + 14);
    s.core.datagram(behind + 14, &decode((behind % 86_400) as u32, -12, "CQ EARLY FN42"));
    let view = s.core.view(behind + 15);
    assert!(view.not_reading);
    assert_eq!(view.listener.text, AHEAD);
}

#[test]
fn after_a_restart_nothing_written_while_closed_is_read() {
    let mut s = Station::new();
    s.poll(T0);
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 14);
    assert_eq!(s.rows(T0 + 14), ["K1ABC"]);
    s.all(&rx(T0 + 15, -12, "CQ CLOSED FN42"));
    let mut core = Core::open(&s.dir.join("config"), &s.dir.join("data")).unwrap();
    core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("W9XYZ".into()), my_grid: Some("EN52".into()), ..Default::default() }));
    let mut reader = Reader::new(&s.dir.join("data"));
    core.poll_files(&mut reader, T0 + 40, &[(Program::Wsjtx, s.folder.clone())]);
    s.all(&rx(T0 + 45, -12, "CQ DL1XYZ JO62"));
    core.poll_files(&mut reader, T0 + 59, &[(Program::Wsjtx, s.folder.clone())]);
    let rows: Vec<String> = core.view(T0 + 59).rows.into_iter().map(|r| r.call).collect();
    assert_eq!(rows, ["DL1XYZ"]);
}

// One contact, from each source alone and from both.

/// A contact with K1ABC, as WSJT-X writes it to its files and sends it over UDP, second by
/// second. `files` and `udp` say which of the two this Companion gets, `ini` whether WSJT-X's
/// settings file gives my callsign and locator. UDP's first Status comes after the files are
/// first read, so that a station known only from UDP is not hidden (review H2).
fn contact(files: bool, udp: bool, ini: bool) -> String {
    let mut s = Station::new();
    if !ini {
        s.core.program_settings("WSJT-X", None);
    }
    let t = T0 + 600;
    s.core.score_done(t - 60, empty_score_reply());
    for now in t - 60..t + 1200 {
        if files {
            s.poll(now);
        }
        // What WSJT-X writes and sends at this second.
        let (line, datagrams): (Option<String>, Vec<Vec<u8>>) = match now as i64 - t as i64 {
            // A decode is written at the end of its slot and arrives over UDP a second later.
            13 => (Some(rx(t, -12, "CQ K1ABC FN42")), vec![]),
            14 => (None, vec![decode((t % 86_400) as u32, -12, "CQ K1ABC FN42")]),
            15 => (Some(tx_line(t + 15, "K1ABC W9XYZ EN52")), vec![tx("K1ABC W9XYZ EN52", true)]),
            28 => (None, vec![tx("K1ABC W9XYZ EN52", false)]),
            43 => (Some(rx(t + 30, -9, "W9XYZ K1ABC -09")), vec![]),
            44 => (None, vec![decode(((t + 30) % 86_400) as u32, -9, "W9XYZ K1ABC -09")]),
            45 => (Some(tx_line(t + 45, "K1ABC W9XYZ R-12")), vec![tx("K1ABC W9XYZ R-12", true)]),
            58 => (None, vec![tx("K1ABC W9XYZ R-12", false)]),
            73 => (Some(rx(t + 60, -8, "W9XYZ K1ABC RR73")), vec![]),
            74 => (None, vec![decode(((t + 60) % 86_400) as u32, -8, "W9XYZ K1ABC RR73")]),
            80 => {
                if files {
                    append(&s.folder.join("wsjtx_log.adi"), &adif(t + 78, "K1ABC"));
                }
                (None, vec![qso_logged(t + 78, "K1ABC", 14_074_000, "FT8", "", t + 15)])
            }
            // WSJT-X's heartbeat-like Status every 15 s, and one at the start.
            n if n % 15 == 7 || n == -59 => (None, vec![status(StatusFields::default())]),
            _ => (None, vec![]),
        };
        if let (Some(line), true) = (line, files) {
            s.all(&line);
        }
        if udp {
            for d in datagrams {
                s.core.datagram(now, &d);
            }
        }
        if now % 5 == 0 {
            s.core.tick(now);
        }
    }
    fs::read_to_string(s.dir.join("data").join("outbox.jsonl")).unwrap_or_default()
}

#[test]
fn files_alone_udp_alone_and_both_make_the_same_record() {
    let files = contact(true, false, true);
    assert!(files.contains(r#""ok":true"#) && files.contains(r#""logged":true"#) && files.contains(r#""ntx":2"#), "{files}");
    assert_eq!(contact(true, true, true), files, "files with UDP beside them");
    assert_eq!(contact(false, true, true), files, "UDP alone, on the one clock");
    assert_eq!(contact(true, true, false), files, "files with UDP beside them, my station from UDP");
}

// A settings file whose files do not grow here (second review L1): WSJT-X runs on another
// computer and is heard over UDP, beside an old folder whose settings give another call.

#[test]
fn a_callsign_from_a_settings_file_whose_files_are_not_growing_is_not_used() {
    let mut s = Station::new();
    s.core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("Q0OLD".into()), my_grid: Some("EN52".into()), ..Default::default() }));
    let t = T0 + 600;
    s.core.score_done(t - 60, empty_score_reply());
    for now in t - 60..t + 120 {
        s.poll(now);
        let datagrams: Vec<Vec<u8>> = match now as i64 - t as i64 {
            -45 => vec![status(StatusFields::default())],
            14 => vec![decode((t % 86_400) as u32, -12, "CQ K1ABC FN42")],
            15 => vec![tx("K1ABC W9XYZ EN52", true)],
            28 => vec![tx("K1ABC W9XYZ EN52", false)],
            45 => vec![tx("K1ABC W9XYZ EN52", true)],
            58 => vec![tx("K1ABC W9XYZ EN52", false)],
            _ => vec![],
        };
        for d in datagrams {
            s.core.datagram(now, &d);
        }
    }
    s.core.tick(t + 2000);
    let outbox = fs::read_to_string(s.dir.join("data").join("outbox.jsonl")).unwrap_or_default();
    assert!(outbox.contains(r#""call":"W9XYZ""#) && !outbox.contains("Q0OLD"), "{outbox}");
}

// With no station from the settings file (review H2).

#[test]
fn files_alone_with_no_station_in_the_settings_make_no_record_and_say_why() {
    assert_eq!(contact(true, false, false), "");
    let mut s = Station::new();
    s.core.program_settings("WSJT-X", Some(ProgramSettings { my_call: Some("W9XYZ".into()), ..Default::default() }));
    s.poll(T0);
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 13);
    let v = s.core.view(T0 + 14).listener;
    assert_eq!((v.ok, v.text.as_str()), (false, "WSJT-X's settings file gives no callsign and grid, so no records can be made. Set My Call and My Grid in WSJT-X."));
    // UDP gives it: the files are used, under UDP's station.
    s.core.datagram(T0 + 14, &status(StatusFields::default()));
    s.all(&rx(T0 + 15, -12, "CQ DL1XYZ JO62"));
    s.poll(T0 + 28);
    assert_eq!(s.rows(T0 + 28), ["DL1XYZ"]);
    assert!(s.core.view(T0 + 28).listener.ok);
}

#[test]
fn with_no_station_in_the_settings_a_status_without_the_message_sent_still_makes_graded_records() {
    // JTDX's Status, like an old WSJT-X's, does not say what is being sent. Made from the
    // files, the records are not marked `+dxcall`.
    let mut s = Station::new();
    s.core.program_settings("WSJT-X", None);
    s.poll(T0);
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 13);
    s.core.datagram(T0 + 14, &status(StatusFields { tx_message: None, ..Default::default() }));
    s.core.score_done(T0 + 14, empty_score_reply());
    for t in [T0 + 15, T0 + 45] {
        s.all(&tx_line(t, "K1ABC W9XYZ EN52"));
        s.poll(t + 1);
    }
    s.core.tick(T0 + 2000);
    let outbox = fs::read_to_string(s.dir.join("data").join("outbox.jsonl")).unwrap();
    assert!(outbox.contains(r#""ntx":2"#) && outbox.contains(&format!(r#""app":"{}""#, osn_companion::core::APP)), "{outbox}");
}

// My own transmissions under another callsign (proposal section 5, review M6).

#[test]
fn transmissions_under_another_call_than_the_settings_give_are_told_and_make_no_record() {
    let mut s = Station::new();
    s.poll(T0);
    s.all(&tx_line(T0 + 15, "K1ABC N0CALL EN52"));
    s.poll(T0 + 16);
    let v = s.core.view(T0 + 17).listener;
    assert_eq!((v.ok, v.text.as_str()), (false, "WSJT-X is transmitting as N0CALL, but gives your callsign as W9XYZ, so no records are made. Set My Call in WSJT-X."));
}

// Lines that cannot be read (review H1).

#[test]
fn an_all_txt_whose_lines_cannot_be_read_is_told_and_udp_feeds_the_rules() {
    let mut s = Station::new();
    s.core.wsjtx_udp(Some(("224.0.0.73".into(), 2237)));
    s.core.listening(T0, Ok(()));
    s.poll(T0);
    let junk = |t: u64| format!("{}    14.074 Rx FT8  1  -12  0.1 1234 CQ JUNK FN42\n", stamp(t).0);
    for slot in (T0..T0 + 150).step_by(15) {
        s.all(&junk(slot));
        s.poll(slot + 13);
        s.core.datagram(slot + 14, &status(StatusFields::default()));
        s.core.datagram(slot + 14, &decode((slot % 86_400) as u32, -3, "CQ DL1XYZ JO62"));
    }
    assert_eq!(s.rows(T0 + 150), ["DL1XYZ"], "UDP feeds the rules");
    let v = s.core.view(T0 + 150).listener;
    assert_eq!(
        (v.ok, v.text.as_str()),
        (false, "Hearing WSJT-X on multicast group 224.0.0.73 port 2237. WSJT-X's ALL.TXT is growing, but the Companion cannot read its lines. Is this a new version of WSJT-X?")
    );
    // Without UDP, the same words alone.
    let mut s = Station::new();
    s.poll(T0);
    for slot in (T0..T0 + 90).step_by(15) {
        s.all(&junk(slot));
        s.poll(slot + 13);
    }
    let v = s.core.view(T0 + 90).listener;
    assert_eq!((v.ok, v.text.as_str()), (false, "WSJT-X's ALL.TXT is growing, but the Companion cannot read its lines. Is this a new version of WSJT-X?"));
}

// UDP from the first second (review L3): before a line has been read from the files, UDP
// feeds the rules.

#[test]
fn before_any_line_of_all_txt_is_read_udp_feeds_the_rules() {
    let mut s = Station::new();
    s.poll(T0);
    s.core.datagram(T0 + 1, &status(StatusFields::default()));
    s.core.datagram(T0 + 14, &decode((T0 % 86_400) as u32, -3, "CQ DL1XYZ JO62"));
    assert_eq!(s.rows(T0 + 15), ["DL1XYZ"]);
}

// The authority rule.

#[test]
fn while_all_txt_grows_udp_feeds_no_rule_and_gives_only_the_station_picked() {
    let mut s = Station::new();
    s.poll(T0);
    s.core.datagram(T0, &status(StatusFields::default()));
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 13);
    // Only on UDP: a decode WSJT-X's file does not have, and a pick.
    s.core.datagram(T0 + 14, &decode((T0 % 86_400) as u32, -3, "CQ DL1XYZ JO62"));
    let picked = "K1ABC W9XYZ EN52".to_string();
    s.core.datagram(T0 + 14, &status(StatusFields { dx_call: "K1ABC", tx_enabled: true, tx_message: Some(&picked), ..Default::default() }));
    assert_eq!(s.rows(T0 + 15), ["K1ABC"]);
    // The pick reaches the score request: the station being called goes first.
    s.all(&rx(T0, -1, "CQ AA1AA FN42"));
    s.poll(T0 + 15);
    let (_, body) = s.core.score_request(T0 + 16).unwrap();
    assert!(body.contains(r#""targets":[{"call":"K1ABC""#), "{body}");
}

#[test]
fn when_all_txt_stops_growing_for_a_minute_udp_feeds_the_rules_until_it_grows_again() {
    let mut s = Station::new();
    s.poll(T0);
    s.core.datagram(T0, &status(StatusFields::default()));
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 13);
    // ALL.TXT switched off in WSJT-X: only UDP brings decodes.
    for slot in (T0 + 15..T0 + 90).step_by(15) {
        s.poll(slot + 13);
        s.core.datagram(slot + 14, &decode((slot % 86_400) as u32, -3, "CQ DL1XYZ JO62"));
    }
    assert_eq!(s.rows(T0 + 90), ["DL1XYZ", "K1ABC"], "from 60 s after ALL.TXT last grew");
    s.all(&rx(T0 + 90, -5, "CQ JA1XYZ PM95"));
    s.poll(T0 + 103);
    s.core.datagram(T0 + 104, &decode(((T0 + 90) % 86_400) as u32, -3, "CQ VK2XYZ QF56"));
    assert!(!s.rows(T0 + 104).contains(&"VK2XYZ".to_string()), "ALL.TXT grows again: back to the files");
    assert!(s.rows(T0 + 104).contains(&"JA1XYZ".to_string()));
}

#[test]
fn no_socket_is_opened_by_default_with_or_without_the_files() {
    let mut s = Station::new();
    s.poll(T0);
    assert_eq!(s.core.listen_on(), None);
    s.core.wsjtx_udp(Some(("127.0.0.1".into(), 2237)));
    assert_eq!(s.core.listen_on(), None, "WSJT-X's own unicast port is never taken");
}

// What the operator is told.

#[test]
fn the_status_says_the_files_are_read_and_when_all_txt_has_not_grown() {
    let mut s = Station::new();
    s.poll(T0);
    let v = s.core.view(T0 + 1).listener;
    assert_eq!((v.ok, v.text.as_str()), (true, "Reading WSJT-X's files. Nothing new from WSJT-X yet."));
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 13);
    let v = s.core.view(T0 + 14).listener;
    assert_eq!((v.ok, v.text.as_str()), (true, "Hearing WSJT-X. Reading WSJT-X's files."));
    s.poll(T0 + 72);
    assert!(s.core.view(T0 + 72).listener.ok);
    s.poll(T0 + 73);
    let v = s.core.view(T0 + 73).listener;
    assert_eq!((v.ok, v.text.as_str()), (false, "WSJT-X's ALL.TXT has not grown for a minute. Is WSJT-X running, and is writing ALL.TXT on?"));
}

#[test]
fn nothing_from_any_source_for_two_minutes_is_an_error_but_a_quiet_band_with_udp_is_not() {
    let mut s = Station::new();
    s.core.wsjtx_udp(Some(("224.0.0.73".into(), 2237)));
    s.core.listening(T0, Ok(()));
    s.poll(T0);
    s.poll(T0 + 119);
    let v = s.core.view(T0 + 119).listener;
    assert_eq!((v.ok, v.text.as_str()), (true, "Reading WSJT-X's files. Nothing new from WSJT-X yet."));
    s.poll(T0 + 120);
    let v = s.core.view(T0 + 120).listener;
    assert_eq!((v.ok, v.text.as_str()), (false, "Nothing from WSJT-X yet. Is it running?"));
    // WSJT-X's heartbeat on UDP: running, on a quiet band.
    s.core.datagram(T0 + 290, &status(StatusFields::default()));
    let v = s.core.view(T0 + 300).listener;
    assert!(v.ok, "{}", v.text);
    s.core.datagram(T0 + 314, &status(StatusFields::default()));
    s.core.datagram(T0 + 314, &decode(((T0 + 300) % 86_400) as u32, -3, "CQ DL1XYZ JO62"));
    let v = s.core.view(T0 + 315).listener;
    assert_eq!(
        (v.ok, v.text.as_str()),
        (true, "Hearing WSJT-X on multicast group 224.0.0.73 port 2237. WSJT-X's ALL.TXT is not growing. Is writing ALL.TXT on in WSJT-X?")
    );
}

#[test]
fn udp_heard_beside_growing_files_is_named_after_them() {
    let mut s = Station::new();
    s.core.wsjtx_udp(Some(("224.0.0.73".into(), 2237)));
    s.core.listening(T0, Ok(()));
    s.poll(T0);
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.poll(T0 + 13);
    s.core.datagram(T0 + 14, &status(StatusFields::default()));
    assert_eq!(s.core.view(T0 + 15).listener.text, "Hearing WSJT-X. Reading WSJT-X's files. Also hearing WSJT-X on multicast group 224.0.0.73 port 2237.");
}

#[test]
fn before_the_first_screen_the_status_is_the_udp_one() {
    let mut s = Station::unanswered();
    s.poll(T0);
    assert!(s.core.view(T0 + 1).listener.text.starts_with("Not listening to WSJT-X's UDP port"), "{}", s.core.view(T0 + 1).listener.text);
}

fn jtdx(write_decoded: Option<bool>) -> Station {
    let mut s = Station::new();
    let folder = s.dir.join("JTDX");
    fs::create_dir_all(&folder).unwrap();
    s.folder = folder;
    s.core.program_settings("WSJT-X", None);
    s.core.program_settings("JTDX", Some(ProgramSettings { my_call: Some("W9XYZ".into()), my_grid: Some("EN52".into()), write_decoded, ..Default::default() }));
    s
}

impl Station {
    fn poll_jtdx(&mut self, now: u64) {
        let found = [(Program::Jtdx, self.folder.clone())];
        self.core.poll_files(&mut self.reader, now, &found);
    }
}

// JTDX's band before its first dial line (review M4).

#[test]
fn jtdx_decodes_held_for_want_of_a_band_are_told() {
    let mut s = jtdx(None);
    s.poll_jtdx(T0);
    let file = s.folder.join(format!("{}_ALL.TXT", &stamp(T0).1[..6]));
    let (_, date, time) = stamp(T0 + 15);
    append(&file, &format!("{date}_{time} -15  0.1 1234 ~ CQ K1ABC FN42\n"));
    s.poll_jtdx(T0 + 28);
    let v = s.core.view(T0 + 28).listener;
    assert_eq!((v.ok, v.text.as_str()), (false, "JTDX's band is not known yet; it will be after your next transmission or band change. Check that JTDX is connected to your radio (CAT)."));
    let (_, date, time) = stamp(T0 + 30);
    append(&file, &format!("{date}_{time}  14.074 MHz  FT8\n{date}_{time} -15  0.1 1234 ~ CQ DL1XYZ JO62\n"));
    s.poll_jtdx(T0 + 43);
    let v = s.core.view(T0 + 43).listener;
    assert_eq!((v.ok, v.text.as_str()), (true, "Hearing JTDX. Reading JTDX's files."));
}

// Two programs writing at once (review L7): one is followed at a time, and the operator told.

#[test]
fn of_two_programs_writing_at_once_one_is_followed_until_it_goes_quiet_and_the_other_named() {
    let mut s = Station::new();
    let jtdx = s.dir.join("JTDX");
    fs::create_dir_all(&jtdx).unwrap();
    s.core.program_settings("JTDX", Some(ProgramSettings { my_call: Some("W9XYZ".into()), my_grid: Some("EN52".into()), ..Default::default() }));
    let found = [(Program::Wsjtx, s.folder.clone()), (Program::Jtdx, jtdx.clone())];
    s.core.poll_files(&mut s.reader, T0, &found);
    let month = jtdx.join(format!("{}_ALL.TXT", &stamp(T0).1[..6]));
    let jtdx_line = |t: u64, call: &str| {
        let (_, date, time) = stamp(t);
        format!("{date}_{time}  7.074 MHz  FT8\n{date}_{time} -15  0.1 1234 ~ CQ {call} FN42\n")
    };
    s.all(&rx(T0, -12, "CQ K1ABC FN42"));
    s.core.poll_files(&mut s.reader, T0 + 13, &found);
    append(&month, &jtdx_line(T0 + 15, "DL1XYZ"));
    s.core.poll_files(&mut s.reader, T0 + 28, &found);
    assert_eq!(s.rows(T0 + 28), ["K1ABC"], "JTDX's decode is not used while WSJT-X is followed");
    assert_eq!(s.core.view(T0 + 28).listener.text, "Hearing WSJT-X. Reading WSJT-X's files. JTDX is writing too; only WSJT-X's files are used.");
    // WSJT-X goes quiet: JTDX is followed.
    for t in (T0 + 30..T0 + 120).step_by(15) {
        append(&month, &jtdx_line(t, "JA1XYZ"));
        s.core.poll_files(&mut s.reader, t + 13, &found);
    }
    assert!(s.core.view(T0 + 118).listener.text.starts_with("Hearing JTDX. Reading JTDX's files."), "{}", s.core.view(T0 + 118).listener.text);
    assert_eq!(s.core.view(T0 + 118).station.unwrap().band, "40m");
}

// Before any line is read (second review L3), an old JTDX folder is not named over WSJT-X.

#[test]
fn before_any_line_is_read_the_status_names_the_instance_with_a_station_then_wsjtx() {
    let mut s = Station::new();
    let jtdx = s.dir.join("JTDX");
    fs::create_dir_all(&jtdx).unwrap();
    let found = [(Program::Jtdx, jtdx.clone()), (Program::Wsjtx, s.folder.clone())];
    s.core.poll_files(&mut s.reader, T0, &found);
    assert_eq!(s.core.view(T0 + 1).listener.text, "Reading WSJT-X's files. Nothing new from WSJT-X yet.");
    // Neither gives a station: WSJT-X.
    s.core.program_settings("WSJT-X", None);
    s.core.poll_files(&mut s.reader, T0 + 1, &found);
    assert!(s.core.view(T0 + 2).listener.text.starts_with("WSJT-X's settings file gives no callsign"), "{}", s.core.view(T0 + 2).listener.text);
}

#[test]
fn jtdx_is_named_and_a_jtdx_writing_only_my_decodes_is_told_so() {
    let mut s = jtdx(Some(false));
    s.poll_jtdx(T0);
    let file = s.folder.join(format!("{}_ALL.TXT", &stamp(T0).1[..6]));
    let (_, date, time) = stamp(T0 + 15);
    append(&file, &format!("{date}_{time}  14.074 MHz  FT8\n{date}_{time} -15  0.1 1234 ~ W9XYZ K1ABC FN42\n"));
    s.poll_jtdx(T0 + 28);
    assert_eq!(s.rows(T0 + 28), ["K1ABC"]);
    assert_eq!(
        s.core.view(T0 + 28).listener.text,
        "Hearing JTDX. Reading JTDX's files. JTDX writes only decodes with your call. Turn on Settings → Reporting → decoded messages for complete records."
    );
    let mut s = jtdx(None);
    s.poll_jtdx(T0);
    assert_eq!(s.core.view(T0 + 1).listener.text, "Reading JTDX's files. Nothing new from JTDX yet.", "JTDX writes every decode by default");
}
