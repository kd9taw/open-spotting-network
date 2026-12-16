//! The two files WSJT-X writes, read line by line and record by record. The shapes follow
//! WSJT-X's own writers: `MainWindow::write_all` for ALL.TXT and `LogBook::QSOToADIF` with
//! `WorkedBefore::add` for wsjtx_log.adi (WSJT-X 2.7 and 3.0 source, read 2026-12-09).

use osn_wsjtx::{parse_adif_record, parse_all_txt_line, AllTxtLine, FileError, LoggedQso};

/// 2026-12-09 14:30:45 UTC.
const T: u64 = 1_796_826_645;

fn line(text: &str) -> Result<AllTxtLine, FileError> {
    parse_all_txt_line(text.as_bytes())
}

#[test]
fn reads_a_decode_line_with_its_slot_start() {
    let got = line("261209_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n").unwrap();
    assert_eq!(
        got,
        AllTxtLine::Rx { slot_start: T, dial_hz: 14_074_000, mode: "FT8".into(), snr: -15, dt: 0.1, df: 1234, message: "CQ K1ABC FN42".into() }
    );
}

#[test]
fn reads_a_transmission_line_with_its_own_second() {
    let got = line("261209_143100    14.074 Tx FT8      0  0.0 1500 K1ABC W9XYZ EN52\n").unwrap();
    assert_eq!(got, AllTxtLine::Tx { t: T + 15, dial_hz: 14_074_000, mode: "FT8".into(), df: Some(1500), message: "K1ABC W9XYZ EN52".into() });
}

#[test]
fn reads_ft4_and_positive_reports() {
    let got = line("261209_143052    14.080 Rx FT4      7  0.2  987 W9XYZ K1ABC +05\n").unwrap();
    assert_eq!(
        got,
        AllTxtLine::Rx { slot_start: T + 7, dial_hz: 14_080_000, mode: "FT4".into(), snr: 7, dt: 0.2, df: 987, message: "W9XYZ K1ABC +05".into() }
    );
}

#[test]
fn reads_a_line_ended_by_crlf_or_a_lone_cr() {
    for end in ["\r\n", "\r\r\n"] {
        let got = line(&format!("261209_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42{end}")).unwrap();
        let AllTxtLine::Rx { message, .. } = got else { panic!("not a decode") };
        assert_eq!(message, "CQ K1ABC FN42");
    }
}

// The line as WSJT-X wrote it. The heard record takes the message as printed, apart from
// the decoder's a-priori and low-confidence marks (tests/heard.rs); the outcome rules read
// the line as it is here.
#[test]
fn keeps_the_message_as_written_apart_from_its_ends() {
    let got = line("261209_143045    14.074 Rx FT8    -15  0.1 1234 W9XYZ K1ABC RR73                      a1\n").unwrap();
    let AllTxtLine::Rx { message, .. } = got else { panic!("not a decode") };
    assert_eq!(message, "W9XYZ K1ABC RR73                      a1");
}

#[test]
fn reads_dial_frequencies_to_the_hertz_without_rounding() {
    let got = line("261209_143045  1296.174 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n").unwrap();
    assert!(matches!(got, AllTxtLine::Rx { dial_hz: 1_296_174_000, .. }));
    let got = line("261209_143045     7.0475 Rx FT4    -15  0.1 1234 CQ K1ABC FN42\n").unwrap();
    assert!(matches!(got, AllTxtLine::Rx { dial_hz: 7_047_500, .. }));
}

#[test]
fn a_line_with_no_line_end_is_not_whole_yet() {
    for half in [
        "261209_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42",
        "261209_143045    14.074 Rx FT8    -15",
        "2612",
        "",
    ] {
        assert_eq!(line(half), Err(FileError::Incomplete), "{half:?}");
    }
}

#[test]
fn a_line_cut_short_or_not_shaped_as_wsjtx_writes_it_cannot_be_read() {
    for junk in [
        "\n",
        "   \r\n",
        "hello there\n",
        "261209_143045    14.074 Rx FT8    -15\n",
        "261209_143045    14.074 Rx FT8    -15  0.1 1234\n",
        "261209_143045    14.074 Rx FT8    -15  0.1 1234   \n",
        "261309_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "260230_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_243045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_146045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209-143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "2612_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        // A playback line, stamped from the file name, has no seconds.
        "261209_1430      14.074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_143045    14,074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_143045    14.0740001 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_143045       .074 Rx FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_143045    14.074 Rq FT8    -15  0.1 1234 CQ K1ABC FN42\n",
        "261209_143045    14.074 Rx FT8    -1x  0.1 1234 CQ K1ABC FN42\n",
        "261209_143045    14.074 Rx FT8    -15  0.x 1234 CQ K1ABC FN42\n",
        "261209_143045    14.074 Rx FT8    -15  0.1 12a4 CQ K1ABC FN42\n",
        "261209_143045    14.074 Rx FT8    -15  0.1 -234 CQ K1ABC FN42\n",
    ] {
        assert_eq!(line(junk), Err(FileError::CannotRead), "{junk:?}");
    }
    assert_eq!(parse_all_txt_line(b"261209_143045    14.074 Rx FT8    -15  0.1 1234 CQ K1\xffABC\n"), Err(FileError::CannotRead));
}

#[test]
fn other_kinds_of_line_wsjtx_writes_are_set_aside_not_misread() {
    assert_eq!(line("261209_143045    14.074 Ck MSK144 -1  0.1 1234 K1ABC W9XYZ\n"), Err(FileError::NotUsed));
    assert_eq!(line("261209_143045    14.074 Vf FT8_SH              K1ABC verified\n"), Err(FileError::NotUsed));
}

const HEADER: &str = "ADIF Export\n<adif_ver:5>3.1.1\n<created_timestamp:15>20261209 143000\n<programid:6>WSJT-X\n<programversion:5>2.7.0\n<eoh>\n";

fn ft8_record() -> String {
    "<call:5>K1ABC <gridsquare:4>FN42 <mode:3>FT8 <rst_sent:3>-10 <rst_rcvd:3>-12 \
     <qso_date:8>20261209 <time_on:6>143000 <qso_date_off:8>20261209 <time_off:6>143115 \
     <band:3>20m <freq:9>14.075200 <station_callsign:5>W9XYZ <my_gridsquare:6>EN52wa <tx_pwr:2>25 <eor>\n"
        .to_string()
}

fn adif(text: &str) -> (usize, Result<LoggedQso, FileError>) {
    parse_adif_record(text.as_bytes())
}

#[test]
fn reads_a_logged_contact_as_wsjtx_writes_it() {
    let record = ft8_record();
    let (used, got) = adif(&record);
    assert_eq!(used, record.len() - 1, "up to and including <eor>");
    assert_eq!(
        got.unwrap(),
        LoggedQso { call: "K1ABC".into(), time_off: T + 30, band: "20m", dial_hz: Some(14_075_200), mode: "FT8".into() }
    );
}

#[test]
fn reads_past_the_header_of_a_new_file() {
    let text = format!("{HEADER}{}", ft8_record());
    let (used, got) = adif(&text);
    assert_eq!(&text[used - 5..used], "<eor>");
    assert_eq!(got.unwrap().call, "K1ABC");
}

#[test]
fn reads_ft4_written_either_way() {
    let mfsk = "<call:5>K1ABC <mode:4>MFSK <submode:3>FT4 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <freq:9>14.081500 <eor>";
    assert_eq!(adif(mfsk).1.unwrap().mode, "FT4");
    let plain = "<call:5>K1ABC <mode:3>FT4 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <freq:9>14.081500 <eor>";
    assert_eq!(adif(plain).1.unwrap().mode, "FT4");
}

#[test]
fn takes_the_band_from_either_field_and_refuses_two_that_disagree() {
    let band_only = "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20M <eor>";
    let got = adif(band_only).1.unwrap();
    assert_eq!((got.band, got.dial_hz), ("20m", None));
    let freq_only = "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <freq:8>7.075200 <eor>";
    let got = adif(freq_only).1.unwrap();
    assert_eq!((got.band, got.dial_hz), ("40m", Some(7_075_200)));
    let disagree = "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>40m <freq:9>14.075200 <eor>";
    assert_eq!(adif(disagree).1, Err(FileError::CannotRead));
}

#[test]
fn reads_upper_case_tags_typed_fields_and_a_four_digit_time() {
    let text = "<CALL:5:S>K1ABC <MODE:3>FT8 <QSO_DATE_OFF:8:D>20261209 <TIME_OFF:4>1431 <BAND:3>20m <EOR>";
    let got = adif(text).1.unwrap();
    assert_eq!((got.call.as_str(), got.time_off), ("K1ABC", T + 15));
}

#[test]
fn a_record_with_no_end_yet_is_not_whole() {
    for half in [
        "",
        HEADER,
        "<call:5>K1ABC <mode:3>FT8",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eo",
        "<call:5>K1",
        "<comment:40>short so far",
    ] {
        assert_eq!(adif(half), (0, Err(FileError::Incomplete)), "{half:?}");
    }
}

#[test]
fn a_whole_record_missing_what_is_needed_cannot_be_read() {
    for bad in [
        "<mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
        "<call:0> <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
        "<call:5>K1ABC <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <time_off:6>143115 <band:3>20m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <band:3>20m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>21m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261309 <time_off:6>143115 <band:3>20m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>146115 <band:3>20m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:5>14311 <band:3>20m <eor>",
        "<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <freq:6>14,075 <eor>",
        "<call:5>K1ABC <call:5>Q2ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
        "<call:5>K1ABC stray <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
        "<call:x>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
        "<call:5 <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>",
    ] {
        let (used, got) = adif(bad);
        assert_eq!((used, got), (bad.len(), Err(FileError::CannotRead)), "{bad:?}");
    }
}

#[test]
fn reads_one_record_at_a_time_and_steps_past_one_it_cannot_read() {
    let text = format!("<call:5 junk <eor>\r\n{}{}", ft8_record(), ft8_record().replace("K1ABC", "QL1XY"));
    let (used, got) = adif(&text);
    assert_eq!(got, Err(FileError::CannotRead));
    let rest = &text[used..];
    let (used, got) = adif(rest);
    assert_eq!(got.unwrap().call, "K1ABC");
    let rest = &rest[used..];
    let (used, got) = adif(rest);
    assert_eq!(got.unwrap().call, "QL1XY");
    assert_eq!(adif(&rest[used..]), (0, Err(FileError::Incomplete)));
}

#[test]
fn a_value_may_hold_anything_its_length_says_even_an_end_tag() {
    let text = "<call:5>K1ABC <comment:11>it's <eor>! <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>";
    let (used, got) = adif(text);
    assert_eq!(used, text.len());
    assert_eq!(got.unwrap().call, "K1ABC");
}

#[test]
fn a_name_in_latin_1_does_not_stop_the_record_being_read() {
    let mut bytes = b"<call:5>K1ABC <name:4>Jos".to_vec();
    bytes.push(0xe9);
    bytes.extend_from_slice(b" <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>");
    assert_eq!(parse_adif_record(&bytes).1.unwrap().call, "K1ABC");
}

#[test]
fn a_length_counted_in_characters_rather_than_bytes_is_followed() {
    // WSJT-X counts a value's length in Qt characters: "Jürgen" is 6 of them and 7 bytes.
    let text = "<call:5>K1ABC <name:6>Jürgen <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>\n<call:5>QL1XY <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143215 <band:3>20m <eor>";
    let (used, got) = adif(text);
    assert_eq!(got.unwrap().call, "K1ABC");
    assert_eq!(adif(&text[used..]).1.unwrap().call, "QL1XY", "and the next record is read in step");
    // Counted in bytes, as the ADIF standard says, it is read the same.
    let bytes = "<call:5>K1ABC <name:7>Jürgen <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>";
    assert_eq!(adif(bytes).1.unwrap().call, "K1ABC");
}

#[test]
fn a_header_that_begins_with_a_tag_is_passed_and_the_first_contact_kept() {
    let text = "<adif_ver:5>3.1.1 <programid:6>WSJT-X <eoh>\n<call:5>K1ABC <mode:3>FT8 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <eor>\n";
    let (used, got) = adif(text);
    assert_eq!(got.unwrap().call, "K1ABC");
    assert_eq!(used, text.trim_end().len());
}

#[test]
fn keeps_a_decodes_time_offset_and_audio_frequency() {
    let got = line("261209_143045    14.074 Rx FT8    -15 -1.3  312 CQ Q0AAA EN52\n").unwrap();
    assert!(matches!(got, AllTxtLine::Rx { dt, df: 312, .. } if dt == -1.3), "{got:?}");
    let got = line("261209_143045    14.074 Rx FT8    -15 12.0 2987 CQ Q0AAA EN52\n").unwrap();
    assert!(matches!(got, AllTxtLine::Rx { dt, df: 2987, .. } if dt == 12.0), "{got:?}");
}
