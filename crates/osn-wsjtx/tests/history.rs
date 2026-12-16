//! The history reader: every ALL.TXT line layout WSJT-X and JTDX have written for FT8 and
//! FT4, read from their source (2026-12-11; tags and files in `src/history.rs`).
//!
//! The fixtures in `fixtures/history/` were built column by column from each writer's
//! Fortran format and Qt stream, with made-up Q0 callsigns.

use osn_wsjtx::{HistoryCounts, HistoryDays, HistoryLine, HistoryReader, DayStation, Layout};

const FIX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/history/");

/// Reads a fixture through one reader, giving what it read and the reader.
fn read_file(name: &str) -> (Vec<HistoryLine>, HistoryReader) {
    let bytes = std::fs::read(format!("{FIX}{name}")).unwrap();
    let mut r = HistoryReader::new();
    let got = bytes.split_inclusive(|&b| b == b'\n').flat_map(|l| r.read(l)).collect();
    (got, r)
}

fn read_lines(lines: &[&str]) -> (Vec<HistoryLine>, HistoryReader) {
    let mut r = HistoryReader::new();
    let got = lines.iter().flat_map(|l| r.read(format!("{l}\n").as_bytes())).collect();
    (got, r)
}

/// A decode as a tuple, for comparing: slot, dial, band, mode, snr, dt, df, message, ap, lowq.
type D = (u64, u64, &'static str, &'static str, i32, f32, u32, String, bool, bool);

fn decodes(lines: &[HistoryLine]) -> Vec<D> {
    lines
        .iter()
        .filter_map(|l| match l {
            HistoryLine::Decode(d) => {
                Some((d.slot_start, d.dial_hz, d.band, d.mode, d.snr, d.dt, d.df, d.message.clone(), d.ap, d.lowq))
            }
            HistoryLine::Tx(_) => None,
        })
        .collect()
}

fn txs(lines: &[HistoryLine]) -> Vec<(u64, u64, &'static str, String)> {
    lines
        .iter()
        .filter_map(|l| match l {
            HistoryLine::Tx(t) => Some((t.t, t.dial_hz, t.mode, t.message.clone())),
            HistoryLine::Decode(_) => None,
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn d(slot: u64, dial: u64, band: &'static str, mode: &'static str, snr: i32, dt: f32, df: u32, msg: &str) -> D {
    (slot, dial, band, mode, snr, dt, df, msg.to_string(), false, false)
}

fn ap(mut x: D, low: bool) -> D {
    x.8 = true;
    x.9 = low;
    x
}

// ---- Promise 1: every known layout gives the same decode, with dt and df -------------------

/// WSJT-X 1.8.0 to 1.9.1: the decoder's own line, not trimmed, message in 22 columns; date and
/// dial on header lines; transmissions stamped `yyMMdd_hhmmss`. Written with CRLF (Windows).
/// The two 14:02 decodes are given, proven by the transmission on their dial; the 14:02:30
/// one is followed by a header and the 14:05:15 one by nothing, so both are counted, not given.
#[test]
fn reads_wsjtx_1_8_lines() {
    let (got, r) = read_file("wsjtx-1.8.0-ALL.TXT");
    let t = 1_509_890_400; // 2017-11-05 14:00:00
    assert_eq!(
        decodes(&got),
        vec![
            d(t + 120, 14_074_000, "20m", "FT8", -12, 0.3, 1234, "CQ Q0XYZ FN42"),
            ap(d(t + 120, 14_074_000, "20m", "FT8", -3, -0.1, 987, "Q0ABC Q0DEF JO22"), true),
        ]
    );
    assert_eq!(txs(&got), vec![(t + 135, 14_074_000, "FT8", "Q0XYZ Q0ABC EN52".to_string())]);
    for l in &got {
        if let HistoryLine::Decode(x) = l {
            assert_eq!(x.layout, Layout::WsjtxOld);
        }
    }
    let c = r.counts();
    assert_eq!((c.decodes, c.transmissions, c.other_mode, c.unreadable, c.dial_unsure), (2, 1, 1, 1, 2), "{c:?}");
}

/// WSJT-X 1.8 and 1.9 on Linux: `t.mid(0,n-2)` cuts the last character of a line that ends
/// in "\n" only, so the annotation's digit, or a trailing space, is lost.
#[test]
fn reads_wsjtx_1_8_lines_written_on_linux() {
    let (got, _) = read_lines(&[
        "2017-11-05 14:02  14.074 MHz  FT8",
        "140200  -3 -0.1  987 ~  Q0ABC Q0DEF JO22     ? a",
        "140200 -12  0.3 1234 ~  CQ Q0XYZ FN42           ",
        "171105_140215  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0ABC EN52",
    ]);
    let t = 1_509_890_400;
    assert_eq!(
        decodes(&got),
        vec![
            ap(d(t + 120, 14_074_000, "20m", "FT8", -3, -0.1, 987, "Q0ABC Q0DEF JO22"), true),
            d(t + 120, 14_074_000, "20m", "FT8", -12, 0.3, 1234, "CQ Q0XYZ FN42"),
        ]
    );
}

/// WSJT-X 1.9.x: a DXpedition message (with ';') is printed in 37 columns, with no annotation.
#[test]
fn reads_a_wsjtx_1_9_dxpedition_line() {
    let (got, _) = read_lines(&[
        "2018-06-01 12:00  14.090 MHz  FT8",
        "120015 -10  0.2  600 ~  Q0ABC RR73; Q0DEF <Q0FOX> -12           ",
        "180601_120030  Transmitting 14.090 MHz  FT8:  Q0FOX Q0ABC R-10",
    ]);
    let x = decodes(&got);
    assert_eq!(x.len(), 1, "{got:?}");
    assert_eq!(x[0].7, "Q0ABC RR73; Q0DEF <Q0FOX> -12");
}

/// WSJT-X 2.0.0: 37 columns, trimmed, `?` in the 37th column.
#[test]
fn reads_wsjtx_2_0_0_lines() {
    let (got, r) = read_file("wsjtx-2.0.0-ALL.TXT");
    let t = 1_545_298_200; // 2018-12-20 09:30:00
    assert_eq!(
        decodes(&got),
        vec![
            d(t, 10_136_000, "30m", "FT8", -15, 0.4, 1500, "CQ Q0XYZ FN42"),
            ap(d(t, 10_136_000, "30m", "FT8", -20, 0.0, 600, "Q0ABC Q0DEF RR73"), true),
            d(t, 10_136_000, "30m", "FT8", -1, -0.5, 2400, "Q0DEF/P Q0GHI/QRP R-07"),
        ]
    );
    assert_eq!(txs(&got), vec![(t + 15, 10_136_000, "FT8", "CQ Q0ABC EN52".to_string())]);
    assert_eq!(r.counts().unreadable, 0);
}

/// WSJT-X 2.0.1 to 3.3.0-beta13: `write_all`, one line per decode with date, dial and mode.
#[test]
fn reads_wsjtx_2_and_3_lines() {
    let (got, r) = read_file("wsjtx-2.x-ALL.TXT");
    let t = 1_696_161_600; // 2023-10-01 12:00:00
    assert_eq!(
        decodes(&got),
        vec![
            d(t, 14_074_000, "20m", "FT8", -12, 0.3, 1234, "CQ Q0XYZ FN42"),
            ap(d(t, 14_074_000, "20m", "FT8", -24, 1.9, 455, "Q0ABC Q0DEF R-12"), true),
            d(t + 30, 14_074_000, "20m", "FT8", 2, -0.2, 1236, "Q0ABC Q0XYZ -05"),
            d(t + 60, 14_080_000, "20m", "FT4", -7, 0.1, 987, "CQ Q0GHI JO22"),
            d(t + 67, 14_080_000, "20m", "FT4", -7, 0.1, 987, "Q0GHI Q0DEF +02"),
            d(t + 180, 50_313_000, "6m", "FT8", -10, 0.2, 1500, "<...> Q0XYZ RR73"),
        ]
    );
    assert_eq!(txs(&got), vec![(t + 15, 14_074_000, "FT8", "Q0XYZ Q0ABC EN52".to_string())]);
    for l in &got {
        if let HistoryLine::Decode(x) = l {
            assert_eq!(x.layout, Layout::Wsjtx);
        }
    }
    assert_eq!(r.counts().other_mode, 1);
}

/// An annotation that is not `a` and a digit, after the 37 columns, is not WSJT-X's.
#[test]
fn a_wsjtx_2_line_with_something_else_after_the_message_cannot_be_read() {
    let (got, r) = read_lines(&["231001_120000    14.074 Rx FT8    -24  1.9  455 Q0ABC Q0DEF R-12                      zz"]);
    assert!(got.is_empty());
    assert_eq!(r.counts().unreadable, 1);
}

/// JTDX 2.1.0-rc149: event lines have no clock offset, transmissions no audio offset.
#[test]
fn reads_jtdx_rc149_lines() {
    let (got, r) = read_file("jtdx-rc149-202005_ALL.TXT");
    let t = 1_588_327_200; // 2020-05-01 10:00:00
    assert_eq!(
        decodes(&got),
        vec![
            d(t, 14_074_000, "20m", "FT8", -9, 0.2, 1300, "CQ Q0XYZ FN42"),
            d(t + 30, 14_074_000, "20m", "FT8", -11, 0.3, 1302, "Q0ABC Q0XYZ -11"),
            d(t + 67, 14_080_000, "20m", "FT4", 3, -0.4, 700, "CQ Q0GHI JO22"),
        ]
    );
    assert_eq!(txs(&got), vec![(t + 15, 14_074_000, "FT8", "Q0XYZ Q0ABC EN52".to_string())]);
    for l in &got {
        if let HistoryLine::Decode(x) = l {
            assert_eq!(x.layout, Layout::Jtdx);
        }
    }
    assert_eq!(r.counts().other_mode, 1);
}

/// JTDX rc150 to 2.2.158: event lines carry the clock offset; transmissions no audio offset.
/// The last slot of a day is written after midnight, dated the next day.
#[test]
fn reads_jtdx_2_2_158_lines_across_midnight() {
    let (got, r) = read_file("jtdx-2.2.158-202112_ALL.TXT");
    let t = 1_639_353_585; // 2021-12-12 23:59:45
    assert_eq!(
        decodes(&got),
        vec![
            d(t - 30, 7_074_000, "40m", "FT8", -14, 0.1, 800, "CQ Q0XYZ FN42"),
            d(t, 7_074_000, "40m", "FT8", -16, 0.2, 805, "Q0ABC Q0XYZ -16"),
            d(t + 15, 7_074_000, "40m", "FT8", -15, 0.1, 810, "Q0XYZ Q0DEF R-03"),
        ]
    );
    assert_eq!(txs(&got), vec![(t - 15, 7_074_000, "FT8", "Q0XYZ Q0ABC EN52".to_string())]);
    assert_eq!(r.counts().unreadable, 0);
}

/// JTDX 2.2.159: transmissions carry the audio offset, as `+1500Hz` or `+ 1500Hz`.
#[test]
fn reads_jtdx_2_2_159_lines() {
    let (got, r) = read_file("jtdx-2.2.159-202203_ALL.TXT");
    let t = 1_646_899_200; // 2022-03-10 08:00:00
    assert_eq!(
        decodes(&got),
        vec![
            d(t, 21_074_000, "15m", "FT8", -5, 0.0, 1000, "CQ Q0XYZ FN42"),
            d(t + 30, 21_074_000, "15m", "FT8", -6, 0.1, 1001, "Q0ABC Q0XYZ -06"),
        ]
    );
    assert_eq!(
        txs(&got),
        vec![
            (t + 15, 21_074_000, "FT8", "Q0XYZ Q0ABC EN52".to_string()),
            (t + 45, 21_074_000, "FT8", "Q0XYZ Q0ABC R-06".to_string()),
        ]
    );
    assert_eq!(r.counts().unreadable, 0);
}

/// One file can hold several layouts: WSJT-X keeps appending to ALL.TXT through upgrades.
#[test]
fn reads_old_and_new_wsjtx_layouts_in_one_file() {
    let (got, _) = read_lines(&[
        "2019-02-20 10:00  14.074 MHz  FT8",
        "100015 -10  0.2  600 ~  CQ Q0XYZ FN42",
        "190220_100030  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0ABC EN52",
        "190226_100030    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
    ]);
    let layouts: Vec<_> = got.iter().filter_map(|l| match l { HistoryLine::Decode(d) => Some(d.layout), _ => None }).collect();
    assert_eq!(layouts, vec![Layout::WsjtxOld, Layout::Wsjtx]);
}

// ---- Promise 2: unknown or corrupt lines are skipped and counted, never guessed ------------

#[test]
fn corrupt_lines_are_counted_and_give_nothing() {
    let bad: &[&[u8]] = &[
        b"",
        b"\n",
        b"hello world\n",
        b"\xff\xfe231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42\n",
        b"231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0X\xc3YZ FN42\n",
        b"231301_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42\n",
        b"231001_126000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42\n",
        b"231001_120000    14,074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42\n",
        b"231001_120000    14.074 Rx FT8    -12 *****1234 CQ Q0XYZ FN42\n",
        b"231001_120000    14.074 Rx FT8   ***  0.3 1234 CQ Q0XYZ FN42\n",
        b"231001_120000    14.074 Rx FT8    -12  0.3 1234 \n",
        b"231001_120000    14.074 Rx FT8    -12  0.3 1234  CQ Q0XYZ FN42\n",
        b"231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42 \x07\n",
        b"20220310_080000  -5  0.0 1000 ~ \n",
        b"20220310_080000  -5  0.0 1000 x CQ Q0XYZ FN42\n",
        b"20220310_080000  -5  0.0 1000 ~ CQ Q0XYZ FN42                 too long here\n",
        b"20220230_080000  -5  0.0 1000 ~ CQ Q0XYZ FN42\n",
        b"100015 -10  0.2  600 ~  CQ Q0XYZ FN42\n", // no header yet: no date or dial
        b"2019-02-30 10:00  14.074 MHz  FT8\n",
        b"190226_100030  Transmitting 14.074 MHz  FT8:\n",
        b"20220310_080015.010(0.05)  Transmitting 21.074 MHz + 1500Hz  FT8:  \n",
    ];
    let mut r = HistoryReader::new();
    for line in bad {
        assert_eq!(r.read(line), vec![], "{:?}", String::from_utf8_lossy(line));
    }
    let c = r.counts();
    assert_eq!(c.lines, bad.len() as u64);
    assert_eq!(c.decodes + c.transmissions, 0);
    assert_eq!(c.unreadable + c.no_context, bad.len() as u64, "{c:?}");
}

/// Every cut of a good line, and every line with one byte changed, is read without a panic;
/// a cut that ends before the message never gives a decode.
#[test]
fn cut_and_changed_lines_never_panic_and_cuts_before_the_message_give_nothing() {
    // Each good line, and the column its message starts in.
    let good = [
        ("231001_120000    14.074 Rx FT8    -24  1.9  455 Q0ABC Q0DEF R-12                    ? a3", 48),
        ("20220310_080000  -5  0.0 1000 ~ CQ Q0XYZ FN42", 32),
        ("20220310_080015.010(0.05)  Transmitting 21.074 MHz + 1500Hz  FT8:  Q0XYZ Q0ABC EN52", 68),
        ("140200  -3 -0.1  987 ~  Q0ABC Q0DEF JO22     ? a1", 24),
        ("181220_093015  Transmitting 10.136 MHz  FT8:  CQ Q0ABC EN52", 46),
        ("2018-12-20 09:30  10.136 MHz  FT8", 33),
    ];
    let primed = || {
        let mut r = HistoryReader::new();
        r.read(b"2017-11-05 14:02  14.074 MHz  FT8\n");
        r.read(b"20220310_080000  21.074 MHz  FT8\n");
        r
    };
    for (g, message_at) in good {
        for cut in 0..g.len() {
            let mut r = primed();
            let mut got = r.read(format!("{}\n", &g[..cut]).as_bytes());
            // A transmission on the old header's dial gives any WSJT-X 1.8.0 to 2.0.0 decode held.
            got.extend(r.read(b"171105_140215  Transmitting 14.074 MHz  FT8:  Q0XYZ Q0ABC EN52\n"));
            if cut <= message_at {
                assert!(!got.iter().any(|l| matches!(l, HistoryLine::Decode(_))), "{:?} gave {got:?}", &g[..cut]);
            }
        }
        for at in 0..g.len() {
            for b in [b' ', b'0', b'9', b'-', b'.', b'~', b'a', b'?', 0u8, 0xffu8] {
                let mut bytes = g.as_bytes().to_vec();
                bytes[at] = b;
                bytes.push(b'\n');
                primed().read(&bytes);
            }
        }
    }
}

#[test]
fn a_jtdx_decode_before_any_dial_line_is_counted_not_guessed() {
    let (got, r) = read_lines(&["20220310_080000  -5  0.0 1000 ~ CQ Q0XYZ FN42"]);
    assert!(got.is_empty());
    assert_eq!(r.counts().no_context, 1);
}

/// JTDX's last slot of a day may be written before or after midnight; with no line before it
/// to tell which, it is skipped.
#[test]
fn a_jtdx_decode_from_the_last_minute_with_nothing_near_it_is_skipped() {
    let (got, r) = read_lines(&[
        "20220310_080000  21.074 MHz  FT8",
        "20220312_235945  -5  0.0 1000 ~ CQ Q0XYZ FN42",
        "20220312_235800  -5  0.0 1000 ~ CQ Q0XYZ FN42",
    ]);
    assert_eq!(decodes(&got).len(), 1, "{got:?}");
    assert_eq!(r.counts().ambiguous_date, 1);
}

/// WSJT-X before 2.0.1 dates decodes by the last header. A slot earlier in the day than the
/// line before it, with no new header, cannot be dated.
#[test]
fn an_old_wsjtx_decode_that_goes_back_in_time_is_skipped() {
    let (got, r) = read_lines(&[
        "2018-12-20 09:30  10.136 MHz  FT8",
        "093000 -15  0.4 1500 ~  CQ Q0XYZ FN42",
        "181220_093015  Transmitting 10.136 MHz  FT8:  CQ Q0ABC EN52",
        "080000 -15  0.4 1500 ~  CQ Q0XYZ FN42",
    ]);
    assert_eq!(decodes(&got).len(), 1);
    assert_eq!(r.counts().ambiguous_date, 1);
}

/// WSJT-X before 2.0.1, started just after midnight: a first decode of the slot before
/// midnight belongs to the day before the header's.
#[test]
fn an_old_wsjtx_decode_just_before_a_midnight_header_is_dated_the_day_before() {
    let (got, _) = read_lines(&["2018-12-21 00:00  10.136 MHz  FT8", "235945 -15  0.4 1500 ~  CQ Q0XYZ FN42", "181221_000000  Transmitting 10.136 MHz  FT8:  CQ Q0ABC EN52"]);
    assert_eq!(decodes(&got)[0].0, 1_545_298_200 - 9 * 3600 - 30 * 60 + 86_400 - 15);
}

// ---- Promise 3: grouped by UTC day, with a stable dedupe key --------------------------------

#[test]
fn groups_by_utc_day_and_drops_repeated_decodes() {
    let (got, _) = read_file("jtdx-2.2.158-202112_ALL.TXT");
    let mut days = HistoryDays::new();
    for l in got.iter().cloned().chain(got.iter().cloned()) {
        days.add(l);
    }
    assert_eq!(days.duplicates(), 3 + 1);
    let out = days.finish("Q0ABC");
    let summary: Vec<_> = out.iter().map(|d| (d.date.clone(), d.decodes.len(), d.tx.len())).collect();
    assert_eq!(summary, vec![("2021-12-12".to_string(), 2, 1), ("2021-12-13".to_string(), 1, 0)]);
    assert_eq!(out[0].day, 1_639_267_200 / 86_400);
}

#[test]
fn the_dedupe_key_is_the_slot_band_mode_and_message_whoever_wrote_it() {
    let mut r = HistoryReader::new();
    r.read(b"20231001_115900  14.074 MHz  FT8 JTDX v2.2.159\n");
    let a = r.read(b"231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42\n").pop();
    let b = r.read(b"20231001_120000 -11  0.2 1236 ~ CQ Q0XYZ FN42\n").pop();
    let (Some(HistoryLine::Decode(a)), Some(HistoryLine::Decode(b))) = (a, b) else { panic!() };
    assert_eq!(a.key(), "1696161600|20m|FT8|CQ Q0XYZ FN42");
    assert_eq!(a.key(), b.key());
}

/// FT4 slots start on a 7.5 s grid and are stamped to the second below; the key carries the
/// true start, as the heard record sends it (`t` 1696161667.5).
#[test]
fn an_ft4_key_carries_the_slots_true_start() {
    let (got, _) = read_file("wsjtx-2.x-ALL.TXT");
    let keys: Vec<String> = got
        .iter()
        .filter_map(|l| match l {
            HistoryLine::Decode(d) if d.mode == "FT4" => Some(d.key()),
            _ => None,
        })
        .collect();
    assert_eq!(keys, vec!["1696161660|20m|FT4|CQ Q0GHI JO22", "1696161667.5|20m|FT4|Q0GHI Q0DEF +02"]);
}

/// A decode stamped off its mode's slot grid (a recording decoded from disk, or a damaged
/// line) is counted, not moved to a slot.
#[test]
fn a_decode_stamped_off_its_slot_grid_is_counted_not_moved() {
    let (got, r) = read_lines(&[
        "231001_120007    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120010    14.080 Rx FT4     -7  0.1  987 CQ Q0GHI JO22",
        "20231001_115900  14.074 MHz  FT8",
        "20231001_120020 -11  0.2 1236 ~ CQ Q0XYZ FN42",
        "2018-12-20 09:30  10.136 MHz  FT8",
        "093010 -15  0.4 1500 ~  CQ Q0XYZ FN42",
    ]);
    assert!(decodes(&got).is_empty(), "{got:?}");
    assert_eq!(r.counts().off_grid, 4);
}

// ---- Promise 4: days under another callsign are flagged ------------------------------------

#[test]
fn days_are_flagged_when_transmissions_show_another_callsign() {
    let day = |d: u32| format!("2310{d:02}");
    let mut lines = Vec::new();
    // Day 1: transmitting as Q0ABC; day 2: as Q0OLD; day 3: both; day 4: listening only;
    // day 5: only free text; day 6: lower case operator call given, CQ with a modifier.
    for (n, tx) in [(1, vec!["Q0XYZ Q0ABC EN52", "CQ Q0ABC EN52"]), (2, vec!["CQ Q0OLD FN31"]), (3, vec!["CQ Q0ABC EN52", "Q0XYZ Q0OLD -10"]), (4, vec![]), (5, vec!["TNX 73 GL"]), (6, vec!["CQ POTA Q0ABC EN52", "<Q0XYZ> Q0ABC RR73"])] {
        lines.push(format!("{}_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42", day(n)));
        for (i, m) in tx.iter().enumerate() {
            lines.push(format!("{}_1200{:02}    14.074 Tx FT8      0  0.0 1500 {m}", day(n), 15 + 30 * i));
        }
    }
    let refs: Vec<&str> = lines.iter().map(|s| s.as_str()).collect();
    let (got, _) = read_lines(&refs);
    let mut days = HistoryDays::new();
    got.into_iter().for_each(|l| days.add(l));
    let out = days.finish("q0abc");
    let flags: Vec<_> = out.iter().map(|d| (d.station.clone(), d.other_call)).collect();
    assert_eq!(
        flags,
        vec![
            (DayStation::Call { call: "Q0ABC".into(), grid: Some("EN52".into()) }, false),
            (DayStation::Call { call: "Q0OLD".into(), grid: Some("FN31".into()) }, true),
            (DayStation::Mixed(vec!["Q0ABC".into(), "Q0OLD".into()]), true),
            (DayStation::NoTransmissions, false),
            (DayStation::Unknown, true),
            (DayStation::Call { call: "Q0ABC".into(), grid: Some("EN52".into()) }, false),
        ]
    );
}

// Review 2, finding 4: the batch carries the base callsign, so a portable suffix on either
// side is the same operator.
#[test]
fn a_day_under_my_callsign_with_a_suffix_is_not_flagged() {
    let (got, _) = read_lines(&[
        "231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0ABC/P EN52",
        "231002_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
        "231002_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0ABC EN52",
    ]);
    let mut days = HistoryDays::new();
    got.into_iter().for_each(|l| days.add(l));
    let flags: Vec<bool> = days.finish("Q0ABC").iter().map(|d| d.other_call).collect();
    assert_eq!(flags, vec![false, false]);
    let mut days = HistoryDays::new();
    read_lines(&["231002_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0ABC EN52"]).0.into_iter().for_each(|l| days.add(l));
    assert!(!days.finish("Q0ABC/P")[0].other_call);
}

// Review 3, finding 2: senders are grouped by base callsign, so a day of both Q0ABC and
// Q0ABC/P is one station; a day with a genuinely different callsign is still Mixed.
#[test]
fn a_day_of_my_callsign_with_and_without_a_suffix_is_one_station() {
    let (got, _) = read_lines(&[
        "231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0ABC/P EN52",
        "231001_120115    14.074 Tx FT8      0  0.0 1500 CQ Q0ABC EN52",
        "231002_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
        "231002_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0ABC/P EN52",
        "231002_120115    14.074 Tx FT8      0  0.0 1500 CQ Q0OLD EN52",
    ]);
    let mut days = HistoryDays::new();
    got.into_iter().for_each(|l| days.add(l));
    let flags: Vec<_> = days.finish("Q0ABC").into_iter().map(|d| (d.station, d.other_call)).collect();
    assert_eq!(
        flags,
        vec![
            (DayStation::Call { call: "Q0ABC".into(), grid: Some("EN52".into()) }, false),
            (DayStation::Mixed(vec!["Q0ABC".into(), "Q0OLD".into()]), true),
        ]
    );
}

// ---- Promise 5: FT8 and FT4 only ------------------------------------------------------------

#[test]
fn only_ft8_and_ft4_are_read() {
    let (got, r) = read_lines(&[
        "231001_120000    14.076 Rx JT65   -20  0.5 1200 CQ Q0JKL FN42",
        "231001_120000    14.078 Rx JT9    -20  0.5 1200 CQ Q0JKL FN42",
        "231001_120000    14.074 Rx FT8_SH -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120000    14.074 Rx FST4   -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120000     7.074 Rx MSK144 -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120000    14.076 Tx JT65     0  0.0 1500 CQ Q0ABC EN52",
        "231001_120000    50.313 Rx Q65-30A -12  0.3 1234 CQ Q0XYZ FN42",
        "231001_120000    14.074 Rx FT8    -12  0.3 1234 CQ Q0XYZ FN42",
        "20231001_1200  -5  0.2 1500 # CQ Q0JKL FN42",
        "1403  -5  0.2 1500 @  CQ Q0GHI FN42",
    ]);
    assert_eq!(got.len(), 1);
    let c: HistoryCounts = r.counts();
    assert_eq!((c.other_mode, c.decodes), (9, 1), "{c:?}");
}

// Rev 54: a transmission keeps its audio offset where the writer printed one: WSJT-X 2.0.1
// on, and JTDX from 2.2.159; WSJT-X 1.8.0 to 2.0.0 and older JTDX print none.
#[test]
fn a_transmission_keeps_its_audio_offset_where_written() {
    let (got, _) = read_lines(&[
        "231001_120015    14.074 Tx FT8      0  0.0 1712 Q0XYZ Q0ABC EN52",
        "20220310_080015.010(0.05)  Transmitting 21.074 MHz + 1500Hz  FT8:  Q0XYZ Q0ABC EN52",
        "20220310_080045.010(0.05)  Transmitting 21.074 MHz +1600Hz  FT8:  Q0XYZ Q0ABC R-05",
        "20211212_235930.050(-0.12)  Transmitting 7.074 MHz  FT8:  Q0XYZ Q0ABC EN52",
        "181220_093015  Transmitting 10.136 MHz  FT8:  CQ Q0ABC EN52",
    ]);
    let dfs: Vec<Option<u32>> = got.iter().filter_map(|l| if let HistoryLine::Tx(t) = l { Some(t.df) } else { None }).collect();
    assert_eq!(dfs, vec![Some(1712), Some(1500), Some(1600), None, None]);
}

// Decision 210 and the Nexus team's finding: callsigns can be shaped as 6-character locators
// (cty.dat: 357 RP Victory-Day calls, GB22GD, RA27AA, PA38MW/LH). A word is a callsign by its
// place in an FT8/FT4 message, never by shape alone: the station after CQ with a grid, a hashed <call>
// (free text has no '<'), the called station (word 1), and the sender (word 2) when word 1 is
// hashed. A locator-shaped sender beside a plain word 1 may be free text ("Q2DX JO22OI" tells
// a station my locator), and so may a locator-shaped word after CQ with no grid ("CQ JO22OI",
// review of ecf566c): alone they name no sender (the day's context may, below).
#[test]
fn a_callsign_is_read_by_its_place_and_a_locator_is_never_taken_for_the_sender() {
    for (message, from) in [
        ("Q2DX JO22OI", None),
        ("Q2DX JO22OI 73", None),
        ("Q2DX JO22OI45", None),
        ("JO22OI 100W", None),
        ("Q2DX RP80AB -05", None),
        ("JO22OI Q0TEST", Some("Q0TEST")),
        ("RP80AB Q0TEST EN52", Some("Q0TEST")),
        ("RP80AB Q0TEST R-05", Some("Q0TEST")),
        ("<RP80AB> Q0TEST RR73", Some("Q0TEST")),
        ("GB22GD/P Q0TEST 73", Some("Q0TEST")),
        ("PA38MW/LH Q0TEST -10", Some("Q0TEST")),
        ("CQ RP80AB", None),
        ("CQ JO22OI", None),
        ("CQ <RP80AB>", Some("RP80AB")),
        ("CQ RP80AB KO85", Some("RP80AB")),
        ("CQ DX RP80AB", None),
        ("CQ DX JO22OI", None),
        ("CQ PA38MW/LH JO22", Some("PA38MW/LH")),
        ("Q2DX <RP80AB> -05", Some("RP80AB")),
        ("<Q2DX> RP80AB RR73", Some("RP80AB")),
        ("<Q2DX> <JO22OI>", Some("JO22OI")),
        ("Q2DX PA38MW/LH R-05", Some("PA38MW/LH")),
        ("Q2DX Q0TEST EN52", Some("Q0TEST")),
        ("Q2DX Q0TEST", Some("Q0TEST")),
        ("CQ Q0TEST FN42", Some("Q0TEST")),
    ] {
        assert_eq!(osn_wsjtx::tx_sender(message).as_deref(), from, "{message}");
    }
}

// The day's context: a locator-shaped sender beside a plain word 1 is the sender when the
// same day shows that callsign by its place (a CQ, a hashed call), or it is today's callsign;
// otherwise it is a locator and splits no day.
#[test]
fn a_locator_shaped_sender_is_read_by_the_days_context() {
    let (got, _) = read_lines(&[
        "230509_120015    14.074 Tx FT8      0  0.0 1500 CQ RP80AB KO85",
        "230509_120115    14.074 Tx FT8      0  0.0 1500 Q2DX RP80AB",
        "230509_120145    14.074 Tx FT8      0  0.0 1500 Q2DX RP80AB RR73",
        "230510_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0TEST FN42",
        "230510_120115    14.074 Tx FT8      0  0.0 1500 Q2DX JO22OI",
        "230511_120115    14.074 Tx FT8      0  0.0 1500 Q2DX RA27AA -05",
        "230512_120115    14.074 Tx FT8      0  0.0 1500 Q2DX JO22OI",
        "230513_120015    14.074 Tx FT8      0  0.0 1500 CQ Q0TEST FN42",
        "230513_120045    14.074 Tx FT8      0  0.0 1500 CQ JO22OI",
        "230513_120115    14.074 Tx FT8      0  0.0 1500 Q2DX JO22OI",
        "230514_120045    14.074 Tx FT8      0  0.0 1500 CQ JO22OI",
        "230514_120115    14.074 Tx FT8      0  0.0 1500 Q2DX JO22OI",
        "230515_120045    14.074 Tx FT8      0  0.0 1500 CQ RA27AA",
    ]);
    let mut days = HistoryDays::new();
    got.into_iter().for_each(|l| days.add(l));
    let stations: Vec<_> = days.finish("RA27AA").into_iter().map(|d| d.station).collect();
    assert_eq!(
        stations,
        vec![
            DayStation::Call { call: "RP80AB".into(), grid: Some("KO85".into()) },
            DayStation::Call { call: "Q0TEST".into(), grid: Some("FN42".into()) },
            DayStation::Call { call: "RA27AA".into(), grid: None },
            DayStation::Unknown,
            DayStation::Call { call: "Q0TEST".into(), grid: Some("FN42".into()) },
            DayStation::Unknown,
            DayStation::Call { call: "RA27AA".into(), grid: None },
        ]
    );
}
