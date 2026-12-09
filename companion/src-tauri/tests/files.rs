//! The file follower, against files in a temporary folder, never the real ones: it starts at
//! the end of each file, never uses a line stamped before its floor, follows new, split and
//! monthly files, survives a shrink, and never reads below the position it stored.
mod support;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use osn_companion::files::{found_in, Event, Follower, Program};
use osn_wsjtx::AllTxtLine;
use support::{Dir, T0};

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

fn rx(slot_start: u64, message: &str) -> String {
    format!("{}    14.074 Rx FT8     -12  0.1 1234 {message}\n", stamp(slot_start).0)
}

fn tx(t: u64, message: &str) -> String {
    format!("{}    14.074 Tx FT8       0  0.0 1500 {message}\n", stamp(t).0)
}

fn adif(time_off: u64, call: &str) -> String {
    let (_, date, time) = stamp(time_off);
    format!("<call:{}>{call} <mode:3>FT8 <qso_date_off:8>{date} <time_off:6>{time} <band:3>20m <freq:9>14.074000 <eor>\n", call.len())
}

fn append(path: &Path, text: &str) {
    OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
}

fn messages(events: &[Event]) -> Vec<String> {
    events
        .iter()
        .map(|e| match e {
            Event::Line(AllTxtLine::Rx { message, .. }) => format!("rx {message}"),
            Event::Line(AllTxtLine::Tx { message, .. }) => format!("tx {message}"),
            Event::Logged(q) => format!("logged {}", q.call),
        })
        .collect()
}

struct Folder {
    _dir: Dir,
    wsjtx: std::path::PathBuf,
    data: std::path::PathBuf,
}

fn folder() -> Folder {
    let dir = Dir::new("files");
    let (wsjtx, data) = (dir.path().join("WSJT-X"), dir.path().join("data"));
    fs::create_dir_all(&wsjtx).unwrap();
    fs::create_dir_all(&data).unwrap();
    Folder { _dir: dir, wsjtx, data }
}

fn open(f: &Folder, program: Program, floor: u64, now: u64) -> Follower {
    Follower::open(program, &f.wsjtx, floor, now, &f.data)
}

#[test]
fn starts_at_the_end_of_each_file_and_reads_only_what_is_added() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, &rx(T0 + 30, "CQ OLD1 FN42"));
    append(&f.wsjtx.join("wsjtx_log.adi"), &format!("WSJT-X ADIF Export<eoh>\n{}", adif(T0 + 30, "OLD2")));
    let mut r = open(&f, Program::Wsjtx, T0, T0 + 60);
    assert!(r.poll(T0 + 61).is_empty());
    assert_eq!(r.state().last_read, None);
    append(&all, &rx(T0 + 60, "CQ K1ABC FN42"));
    append(&all, &tx(T0 + 75, "K1ABC W9XYZ EN52"));
    append(&f.wsjtx.join("wsjtx_log.adi"), &adif(T0 + 120, "K1ABC"));
    assert_eq!(messages(&r.poll(T0 + 121)), ["rx CQ K1ABC FN42", "tx K1ABC W9XYZ EN52", "logged K1ABC"]);
    assert_eq!(r.state().last_read, Some(T0 + 121));
    assert!(r.poll(T0 + 122).is_empty());
}

#[test]
fn a_half_written_line_waits_for_its_end() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, "");
    let mut r = open(&f, Program::Wsjtx, T0, T0);
    let line = rx(T0 + 15, "CQ K1ABC FN42");
    append(&all, &line[..20]);
    assert!(r.poll(T0 + 29).is_empty());
    append(&all, &line[20..]);
    assert_eq!(messages(&r.poll(T0 + 30)), ["rx CQ K1ABC FN42"]);
}

#[test]
fn no_line_or_contact_stamped_before_the_floor_is_used() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, "");
    let mut r = open(&f, Program::Wsjtx, T0 + 100, T0);
    append(&all, &rx(T0 + 90, "CQ EARLY FN42"));
    append(&all, &tx(T0 + 99, "EARLY W9XYZ EN52"));
    append(&f.wsjtx.join("wsjtx_log.adi"), &adif(T0 + 99, "EARLY"));
    append(&all, &rx(T0 + 105, "CQ K1ABC FN42"));
    append(&f.wsjtx.join("wsjtx_log.adi"), &adif(T0 + 100, "K1ABC"));
    assert_eq!(messages(&r.poll(T0 + 120)), ["rx CQ K1ABC FN42", "logged K1ABC"]);
}

#[test]
fn a_restart_reads_nothing_written_while_the_companion_was_closed() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, "");
    let mut r = open(&f, Program::Wsjtx, T0, T0);
    append(&all, &rx(T0 + 15, "CQ K1ABC FN42"));
    assert_eq!(r.poll(T0 + 30).len(), 1);
    drop(r);
    // Written while closed, stamped after the floor.
    append(&all, &rx(T0 + 45, "CQ CLOSED FN42"));
    append(&f.wsjtx.join("wsjtx_log.adi"), &adif(T0 + 50, "CLOSED"));
    let mut r = open(&f, Program::Wsjtx, T0, T0 + 60);
    assert!(r.poll(T0 + 61).is_empty());
    append(&all, &rx(T0 + 60, "CQ DL1XYZ JO62"));
    assert_eq!(messages(&r.poll(T0 + 75)), ["rx CQ DL1XYZ JO62"]);
}

#[test]
fn a_file_that_shrank_is_read_again_from_its_start_under_the_floor() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, &rx(T0, "CQ OLD1 FN42").repeat(5));
    let mut r = open(&f, Program::Wsjtx, T0 + 100, T0 + 100);
    // Emptied, then written again: one old line copied back, one new one.
    fs::write(&all, "").unwrap();
    assert!(r.poll(T0 + 101).is_empty());
    append(&all, &rx(T0 + 15, "CQ OLD2 FN42"));
    append(&all, &rx(T0 + 105, "CQ K1ABC FN42"));
    assert_eq!(messages(&r.poll(T0 + 120)), ["rx CQ K1ABC FN42"]);
}

#[test]
fn split_and_monthly_files_are_followed_and_a_new_month_is_read_from_its_start() {
    let f = folder();
    let december = f.wsjtx.join("2026-12-ALL.TXT");
    append(&december, &rx(T0, "CQ OLD1 FN42"));
    append(&f.wsjtx.join("2026-ALL.TXT"), &rx(T0, "CQ OLD2 FN42"));
    let mut r = open(&f, Program::Wsjtx, T0, T0 + 30);
    append(&december, &rx(T0 + 30, "CQ K1ABC FN42"));
    assert_eq!(messages(&r.poll(T0 + 45)), ["rx CQ K1ABC FN42"]);
    // The month turns: WSJT-X starts a new file, which is read whole.
    append(&f.wsjtx.join("2027-01-ALL.TXT"), &format!("{}{}", rx(T0 + 45, "CQ DL1XYZ JO62"), tx(T0 + 60, "DL1XYZ W9XYZ EN52")));
    assert_eq!(messages(&r.poll(T0 + 61)), ["rx CQ DL1XYZ JO62", "tx DL1XYZ W9XYZ EN52"]);
    assert_eq!(r.state().last_read, Some(T0 + 61));
}

#[test]
fn files_the_program_does_not_write_are_not_read() {
    let f = folder();
    let mut r = open(&f, Program::Wsjtx, T0, T0);
    for name in ["ALL_WSPR.TXT", "notes.txt", "202612_ALL.TXT", "ALL.TXT.bak"] {
        append(&f.wsjtx.join(name), &rx(T0 + 15, "CQ K1ABC FN42"));
    }
    assert!(r.poll(T0 + 30).is_empty());
    assert_eq!(r.state().last_read, None);
}

#[test]
fn the_stored_position_is_a_floor_even_when_the_clock_goes_back() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    let away = f.wsjtx.join("moved-away");
    append(&all, "");
    let mut r = open(&f, Program::Wsjtx, T0, T0);
    // Stamped well after every floor below, as after a clock set back.
    append(&all, &rx(T0 + 900, "CQ READ1 FN42"));
    assert_eq!(r.poll(T0 + 30).len(), 1);
    drop(r);
    fs::rename(&all, &away).unwrap();
    let mut r = open(&f, Program::Wsjtx, T0, T0 + 60);
    assert!(r.poll(T0 + 61).is_empty());
    // The same file comes back while this run follows the folder: it appeared after the
    // start, and is read from where reading stopped, not from its start.
    fs::rename(&away, &all).unwrap();
    append(&all, &rx(T0 + 915, "CQ K1ABC FN42"));
    assert_eq!(messages(&r.poll(T0 + 75)), ["rx CQ K1ABC FN42"]);
}

// JTDX: its monthly file, and the look back for its last dial line on start.

/// `yyyyMMdd_hhmmss` as JTDX dates a line.
fn jtdx_stamp(t: u64) -> String {
    let (_, date, time) = stamp(t);
    format!("{date}_{time}")
}

fn jtdx_month(t: u64) -> String {
    format!("{}_ALL.TXT", &stamp(t).1[..6])
}

fn jtdx_dial(t: u64, mhz: &str) -> String {
    format!("{}  {mhz} MHz  FT8\n", jtdx_stamp(t))
}

fn jtdx_rx(slot_start: u64, message: &str) -> String {
    format!("{} -15  0.1 1234 ~ {message}\n", jtdx_stamp(slot_start))
}

fn jtdx_tx(t: u64, mhz: &str, message: &str) -> String {
    format!("{}.034(0)  Transmitting {mhz} MHz + 1500Hz  FT8:  {message}\n", jtdx_stamp(t))
}

fn band(events: &[Event]) -> Vec<u64> {
    events.iter().filter_map(|e| if let Event::Line(AllTxtLine::Rx { dial_hz, .. }) = e { Some(*dial_hz) } else { None }).collect()
}

#[test]
fn jtdx_on_start_takes_the_band_from_its_last_dial_line_only() {
    let f = folder();
    let now = T0 + 3600;
    let file = f.wsjtx.join(jtdx_month(now));
    // An older dial, the last dial line (7.074), then a transmission on 14.074 and decodes.
    append(&file, &format!("{}{}{}{}", jtdx_dial(T0, "18.1"), jtdx_dial(T0 + 60, "7.074"), jtdx_tx(T0 + 75, "14.074", "K1ABC W9XYZ EN52"), jtdx_rx(T0 + 90, "CQ OLD1 FN42")));
    let mut r = open(&f, Program::Jtdx, now, now);
    assert!(r.poll(now + 1).is_empty(), "nothing from before the start is given, the dial line included");
    append(&file, &jtdx_rx(now + 15, "CQ K1ABC FN42"));
    assert_eq!(band(&r.poll(now + 30)), [7_074_000], "the band is the last dial line's, never a transmission's");
}

#[test]
fn jtdx_with_no_dial_line_this_month_gives_no_decode_until_jtdx_says_its_dial() {
    let f = folder();
    let now = T0 + 3600;
    let file = f.wsjtx.join(jtdx_month(now));
    append(&file, &format!("{}{}", jtdx_tx(T0 + 75, "14.074", "K1ABC W9XYZ EN52"), jtdx_rx(T0 + 90, "CQ OLD1 FN42")));
    let mut r = open(&f, Program::Jtdx, now, now);
    append(&file, &jtdx_rx(now + 15, "CQ K1ABC FN42"));
    assert!(r.poll(now + 30).is_empty());
    append(&file, &jtdx_dial(now + 40, "14.074"));
    append(&file, &jtdx_rx(now + 45, "CQ K1ABC FN42"));
    assert_eq!(band(&r.poll(now + 60)), [14_074_000]);
}

#[test]
fn jtdx_follows_its_new_month_and_dates_the_last_slot_of_a_day_by_the_read_time() {
    let f = folder();
    // 2026-12-31 23:59:00 UTC.
    let eve = 1_798_761_540;
    assert_eq!(stamp(eve).1, "20261231");
    append(&f.wsjtx.join(jtdx_month(eve)), &jtdx_dial(eve - 600, "14.074"));
    let mut r = open(&f, Program::Jtdx, eve, eve);
    // The 23:59:45 slot, written just after midnight into January's file, dated 1 January.
    let midnight = eve + 60;
    append(&f.wsjtx.join(jtdx_month(midnight)), &format!("{}_{}  -3  0.1 1234 ~ CQ K1ABC FN42\n", stamp(midnight).1, stamp(midnight - 15).2));
    let got = r.poll(midnight + 1);
    assert!(matches!(got.as_slice(), [Event::Line(AllTxtLine::Rx { slot_start, dial_hz: 14_074_000, .. })] if *slot_start == midnight - 15), "{:?}", messages(&got));
}

#[test]
fn wsjtx_files_in_a_jtdx_folder_and_jtdx_files_in_a_wsjtx_folder_are_not_read() {
    let f = folder();
    let now = T0 + 3600;
    let mut r = open(&f, Program::Jtdx, now, now);
    append(&f.wsjtx.join("ALL.TXT"), &rx(now + 15, "CQ K1ABC FN42"));
    append(&f.wsjtx.join("2026-12-ALL.TXT"), &rx(now + 15, "CQ K1ABC FN42"));
    assert!(r.poll(now + 30).is_empty());
}

// Lines that cannot be read (review H1) are counted apart from lines read: bytes alone are no
// sign of life.

#[test]
fn lines_that_cannot_be_read_are_told_apart_from_lines_read_and_from_lines_not_used() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, "");
    let mut r = open(&f, Program::Wsjtx, T0, T0);
    // A WSJT-X that writes a column more.
    append(&all, &format!("{}    14.074 Rx FT8  1  -12  0.1 1234 CQ K1ABC FN42\n", stamp(T0 + 15).0).repeat(3));
    assert!(r.poll(T0 + 30).is_empty());
    assert_eq!((r.state().last_read, r.state().last_unreadable), (None, Some(T0 + 30)));
    // Lines about something else are neither.
    append(&all, &format!("{}    14.074 Ck MSK144 -1  0.1 1234 K1ABC W9XYZ\n", stamp(T0 + 45).0));
    assert!(r.poll(T0 + 50).is_empty());
    assert_eq!((r.state().last_read, r.state().last_unreadable), (None, Some(T0 + 30)));
    append(&all, &rx(T0 + 60, "CQ K1ABC FN42"));
    r.poll(T0 + 75);
    assert_eq!((r.state().last_read, r.state().last_unreadable), (Some(T0 + 75), Some(T0 + 30)));
}

// A file replaced by a copy of itself (review M5), as a sync tool or a restore leaves it.

#[test]
fn a_file_replaced_by_a_copy_of_itself_gives_only_its_new_lines() {
    let f = folder();
    let all = f.wsjtx.join("ALL.TXT");
    append(&all, "");
    let mut r = open(&f, Program::Wsjtx, T0, T0);
    let before = format!("{}{}{}", rx(T0 + 15, "CQ K1ABC FN42"), tx(T0 + 30, "K1ABC W9XYZ EN52"), tx(T0 + 60, "K1ABC W9XYZ EN52"));
    append(&all, &before);
    assert_eq!(r.poll(T0 + 61).len(), 3);
    let copy = f.wsjtx.join("ALL.TXT.copy");
    fs::write(&copy, format!("{before}{}", tx(T0 + 90, "K1ABC W9XYZ R-12"))).unwrap();
    fs::rename(&copy, &all).unwrap();
    assert_eq!(messages(&r.poll(T0 + 91)), ["tx K1ABC W9XYZ R-12"]);
}

// Instances started with `--rig-name` keep folders of their own (proposal section 5).

#[test]
fn the_folders_of_instances_started_with_a_rig_name_are_found() {
    let dir = Dir::new("found");
    for name in ["WSJT-X", "WSJT-X - IC-7300", "JTDX", "JTDX - FT-991", "WSJT-X-backup", "GridTracker"] {
        fs::create_dir_all(dir.path().join(name)).unwrap();
    }
    fs::write(dir.path().join("WSJT-X - file"), "").unwrap();
    let found: Vec<(Program, String)> = found_in(dir.path()).into_iter().map(|(p, d)| (p, d.file_name().unwrap().to_string_lossy().into_owned())).collect();
    assert_eq!(
        found,
        [(Program::Jtdx, "JTDX".to_string()), (Program::Jtdx, "JTDX - FT-991".to_string()), (Program::Wsjtx, "WSJT-X".to_string()), (Program::Wsjtx, "WSJT-X - IC-7300".to_string())]
    );
}

// JTDX's look-back (review M4 and M7): last month's file too, and never more than the last
// 8 MB of a file.

/// The month before `t`'s, as JTDX names its file.
fn jtdx_last_month(t: u64) -> String {
    let (_, date, _) = stamp(t);
    let (y, m): (u32, u32) = (date[..4].parse().unwrap(), date[4..6].parse().unwrap());
    let (y, m) = if m == 1 { (y - 1, 12) } else { (y, m - 1) };
    format!("{y:04}{m:02}_ALL.TXT")
}

#[test]
fn jtdx_looks_back_into_last_months_file_when_this_months_has_no_dial_line() {
    let f = folder();
    let now = T0 + 3600;
    append(&f.wsjtx.join(jtdx_last_month(now)), &format!("{}{}", jtdx_dial(T0 - 40 * 86_400, "7.074"), jtdx_rx(T0 - 40 * 86_400 + 15, "CQ OLD1 FN42")));
    let file = f.wsjtx.join(jtdx_month(now));
    append(&file, &jtdx_rx(T0, "CQ OLD2 FN42"));
    let mut r = open(&f, Program::Jtdx, now, now);
    append(&file, &jtdx_rx(now + 15, "CQ K1ABC FN42"));
    assert_eq!(band(&r.poll(now + 30)), [7_074_000]);
    assert_eq!(r.state().last_held, None);
}

#[test]
fn jtdx_decodes_held_for_want_of_a_dial_are_counted() {
    let f = folder();
    let now = T0 + 3600;
    let file = f.wsjtx.join(jtdx_month(now));
    append(&file, "");
    let mut r = open(&f, Program::Jtdx, now, now);
    append(&file, &jtdx_rx(now + 15, "CQ K1ABC FN42"));
    assert!(r.poll(now + 30).is_empty());
    assert_eq!((r.state().last_read, r.state().last_held), (None, Some(now + 30)));
    append(&file, &jtdx_dial(now + 40, "14.074"));
    r.poll(now + 45);
    assert_eq!(r.state().last_read, Some(now + 45), "a dial line is a line read");
}

#[test]
fn jtdx_looks_back_no_further_than_the_last_8_mb_of_a_file() {
    let f = folder();
    let now = T0 + 3600;
    let file = f.wsjtx.join(jtdx_month(now));
    let filler = jtdx_rx(T0 + 60, "CQ OLD1 FN42");
    let lines = (8 << 20) / filler.len() + 1;
    append(&file, &format!("{}{}", jtdx_dial(T0, "7.074"), filler.repeat(lines)));
    let mut r = open(&f, Program::Jtdx, now, now);
    append(&file, &jtdx_rx(now + 15, "CQ K1ABC FN42"));
    assert!(r.poll(now + 30).is_empty(), "the dial line is over 8 MB back");
    // Within 8 MB it is found.
    let f = folder();
    let file = f.wsjtx.join(jtdx_month(now));
    append(&file, &format!("{}{}", jtdx_dial(T0, "7.074"), filler.repeat(lines - 2)));
    let mut r = open(&f, Program::Jtdx, now, now);
    append(&file, &jtdx_rx(now + 15, "CQ K1ABC FN42"));
    assert_eq!(band(&r.poll(now + 30)), [7_074_000]);
}
