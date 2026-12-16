//! JTDX's files, as JTDX 2.2.159 writes them (source read 2026-12-09): `yyyyMM_ALL.TXT`
//! from `MainWindow::readFromStdout` (decodes), `MainWindow::guiUpdate` (transmissions) and
//! `MainWindow::handle_transceiver_update` (dial changes); `wsjtx_log.adi` from
//! `ADIF::addQSOToFile`; and its settings, `JTDX.ini`.

mod common;
use common::Packet;
use osn_wsjtx::{parse, Message, Session};
use osn_wsjtx::{parse_adif_record, parse_settings_ini, AllTxtLine, FileError, JtdxAllTxt, ProgramSettings};

/// 2026-12-09 14:30:45 UTC.
const T: u64 = 1_796_826_645;

fn read(j: &mut JtdxAllTxt, line: &str, read_at: u64) -> Result<Option<AllTxtLine>, FileError> {
    j.read(line.as_bytes(), read_at)
}

/// A JTDX that has said its dial: 14.074 MHz, FT8.
fn on_20m() -> JtdxAllTxt {
    let mut j = JtdxAllTxt::new();
    assert_eq!(read(&mut j, "20261209_143000  14.074 MHz  FT8\n", T), Ok(None));
    j
}

#[test]
fn reads_a_decode_with_its_slot_start_and_the_dial_from_the_last_dial_line() {
    let mut j = on_20m();
    let got = read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n", T + 14).unwrap();
    assert_eq!(
        got,
        Some(AllTxtLine::Rx { slot_start: T, dial_hz: 14_074_000, mode: "FT8".into(), snr: -15, dt: 0.1, df: 1234, message: "CQ K1ABC FN42".into() })
    );
}

#[test]
fn reads_an_ft4_decode_by_its_marker() {
    let mut j = on_20m();
    let got = read(&mut j, "20261209_143052   7  0.2  987 : W9XYZ K1ABC +05\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { slot_start, snr: 7, ref mode, ref message, .. })
        if slot_start == T + 7 && mode == "FT4" && message == "W9XYZ K1ABC +05"));
}

#[test]
fn drops_jtdxs_mark_after_the_message_even_against_a_full_length_one() {
    let mut j = on_20m();
    let got = read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42             *\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { ref message, .. }) if message == "CQ K1ABC FN42"));
    let got = read(&mut j, "20261209_143045 -15  0.1 1234 ~ <PJ4/K1ABC> W9XYZ/P RR73 7^\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { ref message, .. }) if message == "<PJ4/K1ABC> W9XYZ/P RR73 7"), "{got:?}");
}

#[test]
fn a_decode_before_any_dial_is_known_gives_nothing() {
    let mut j = JtdxAllTxt::new();
    assert_eq!(read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n", T + 14), Ok(None));
}

#[test]
fn a_decode_written_after_midnight_belongs_to_the_day_before() {
    let mut j = on_20m();
    let midnight = T - (T % 86_400) + 86_400;
    // JTDX dates the line when it writes it, and stamps it with the slot's time of day.
    let got = read(&mut j, "20261210_235945  -3  0.1 1234 ~ CQ K1ABC FN42\n", midnight + 1).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { slot_start, .. }) if slot_start == midnight - 15), "{got:?}");
    let got = read(&mut j, "20261209_235945  -3  0.1 1234 ~ CQ K1ABC FN42\n", midnight - 1).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { slot_start, .. }) if slot_start == midnight - 15), "{got:?}");
}

#[test]
fn reads_a_transmission_and_takes_its_dial() {
    let mut j = JtdxAllTxt::new();
    let got = read(&mut j, "20261209_143100.034(0)  Transmitting 14.074 MHz + 1500Hz  FT8:  K1ABC W9XYZ EN52                     \n", T + 16);
    assert_eq!(got, Ok(Some(AllTxtLine::Tx { t: T + 15, dial_hz: 14_074_000, mode: "FT8".into(), df: Some(1500), message: "K1ABC W9XYZ EN52".into() })));
    let got = read(&mut j, "20261209_143115 -15  0.1 1234 ~ W9XYZ K1ABC -09\n", T + 44).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { dial_hz: 14_074_000, .. })));
}

#[test]
fn reads_a_retransmission_and_the_debug_form_as_transmissions() {
    let mut j = JtdxAllTxt::new();
    let re = read(&mut j, "20261209_143106.500(-0.25)  Retransmitting 14.074 MHz +1500Hz  FT8:  K1ABC W9XYZ R-12\n", T + 22);
    assert!(matches!(re, Ok(Some(AllTxtLine::Tx { t, ref message, .. })) if t == T + 21 && message == "K1ABC W9XYZ R-12"), "{re:?}");
    let debug = read(&mut j, "20261209_143130.012(0)  JTDX v2.2.159 Transmitting 7.0475 MHz + 1500Hz  FT4:  CQ W9XYZ EN52\n", T + 46);
    assert!(matches!(debug, Ok(Some(AllTxtLine::Tx { dial_hz: 7_047_500, ref mode, .. })) if mode == "FT4"), "{debug:?}");
}

#[test]
fn reads_both_forms_of_dial_line() {
    let mut j = JtdxAllTxt::new();
    assert_eq!(read(&mut j, "20261209_143000  7.0475 MHz  FT4 JTDX v2.2.159\n", T), Ok(None));
    let got = read(&mut j, "20261209_143052   7  0.2  987 : W9XYZ K1ABC +05\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { dial_hz: 7_047_500, .. })));
    assert_eq!(read(&mut j, "20261209_143000  28 MHz  FT8\n", T), Ok(None));
    let got = read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { dial_hz: 28_000_000, .. })));
}

#[test]
fn other_lines_jtdx_writes_are_set_aside() {
    let mut j = on_20m();
    for other in [
        "20261209_1430  -15  0.1 1234 # CQ K1ABC FN42\n",
        "20261209_143112.345(0)  Halt Tx triggered at TX: manual 14.074 MHz  FT8:  K1ABC W9XYZ EN52\n",
        "20261209_143112.345(0)  AF TX/RX 1500/1500Hz AutoSeq1-On AutoTx-On\n",
        "                     AF TX/RX 1500/1500Hz AutoSeq1-On AutoTx-On SShotQSO-Off Hound mode-Off\n",
        " Skip Tx1-Off HaltTxReplyOther-Off\n",
        "Counters: answerCQ-Off value=1; answerInCall-Off value=1\n",
    ] {
        assert_eq!(read(&mut j, other, T), Err(FileError::NotUsed), "{other:?}");
    }
}

#[test]
fn a_line_cut_short_or_misshapen_cannot_be_read_and_one_with_no_end_waits() {
    let mut j = on_20m();
    assert_eq!(read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42", T), Err(FileError::Incomplete));
    for junk in [
        "\n",
        "hello\n",
        "20261209_143045 -15  0.1 1234 ~\n",
        "20261209_143045 -15  0.1 1234 ~ \n",
        "20261309_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n",
        "20261209_146045 -15  0.1 1234 ~ CQ K1ABC FN42\n",
        "20261209_143045 -1x  0.1 1234 ~ CQ K1ABC FN42\n",
        "20261209_143045 -15  0.x 1234 ~ CQ K1ABC FN42\n",
        "20261209_143045 -15  0.1 12a4 ~ CQ K1ABC FN42\n",
        "20261209_143045 -15  0.1 1234 ? CQ K1ABC FN42\n",
        "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42             *xx\n",
        "20261209_143000  14,074 MHz  FT8\n",
        "20261209_143000  14.074 kHz  FT8\n",
        "20261209_143100.034(0)  Transmitting 14.074 MHz + 1500Hz  FT8:\n",
        "20261209_143100.034(0)  Transmitting 14.074 MHz + 15x0Hz  FT8:  K1ABC W9XYZ EN52\n",
        "20261209_143100.034(0)  Transmitting 14.074 MHz + 1500Hz  FT8  K1ABC W9XYZ EN52\n",
        "20261209_143100.034  Transmitting 14.074 MHz + 1500Hz  FT8:  K1ABC W9XYZ EN52\n",
        "20261209_143100.034(zero)  Transmitting 14.074 MHz + 1500Hz  FT8:  K1ABC W9XYZ EN52\n",
    ] {
        assert_eq!(read(&mut j, junk, T + 14), Err(FileError::CannotRead), "{junk:?}");
    }
}

#[test]
fn reads_jtdxs_log_as_wsjtxs() {
    let text = "WSJT-X ADIF Export<eoh>\n<call:5>K1ABC <gridsquare:4>FN42 <mode:4>MFSK <submode:3>FT4 <rst_sent:3>-10 <rst_rcvd:3>-12 \
                <qso_date:8>20261209 <time_on:6>143000 <qso_date_off:8>20261209 <time_off:6>143115 <band:3>20m <freq:9>14.081500 \
                <station_callsign:5>W9XYZ <my_gridsquare:4>EN52 <eqsl_qsl_sent:1>Y <eor>\n";
    let (used, got) = parse_adif_record(text.as_bytes());
    let got = got.unwrap();
    assert_eq!((got.call.as_str(), got.time_off, got.band, got.mode.as_str()), ("K1ABC", T + 30, "20m", "FT4"));
    assert_eq!(&text[used - 5..used], "<eor>");
}

#[test]
fn reads_the_settings_both_programs_keep() {
    let jtdx = "[Common]\nMode=FT8\nDialFreq=14074000\n\n[Configuration]\nMyCall=W9XYZ\nMyGrid=EN52wa\n\
                UDPServer=224.0.0.73\nUDPServerPort=2237\nWriteDecodedALLTXT=false\nWriteDecodedDebugALLTXT=false\n";
    assert_eq!(
        parse_settings_ini(jtdx),
        ProgramSettings {
            my_call: Some("W9XYZ".into()),
            my_grid: Some("EN52wa".into()),
            udp_server: Some("224.0.0.73".into()),
            udp_port: Some(2237),
            write_decoded: Some(false),
        }
    );
    let wsjtx = "[MainWindow]\nMyCall=NOT1ME\n[Configuration]\r\nMyCall=K1ABC/P\r\nMyGrid=\"FN42\"\r\nUDPServer=127.0.0.1\r\nUDPServerPort=2237\r\n";
    let got = parse_settings_ini(wsjtx);
    assert_eq!((got.my_call.as_deref(), got.my_grid.as_deref(), got.write_decoded), (Some("K1ABC/P"), Some("FN42"), None));
    assert_eq!(parse_settings_ini("[Configuration]\nMyCall=\nUDPServerPort=port\nWriteDecodedALLTXT=maybe\n"), ProgramSettings::default());
}

/// JTDX's Status, as `MessageClient::status_update` builds it: WSJT-X's fields up to the
/// sub-mode, then fast mode and "Tx first", and no transmitted text.
fn jtdx_status(transmitting: bool) -> Vec<u8> {
    let mut p = Packet::new(1);
    p.u64(14_074_000).str("FT8").str("K1ABC").str("-10").str("FT8").bool(true).bool(transmitting).bool(false)
        .u32(1500).u32(1500).str("W9XYZ").str("EN52").str("FN42").bool(false).str("").bool(false).bool(false);
    p.0
}

#[test]
fn over_udp_jtdx_does_not_say_what_it_sends_so_its_records_are_marked_dxcall() {
    let Message::Status(s) = parse(&jtdx_status(true)).unwrap() else { panic!("not a status") };
    assert_eq!((s.dx_call.as_str(), s.tx_message), ("K1ABC", None));
    let mut session = Session::new("companion/0.1");
    for (dt, on) in [(0, true), (13, false), (30, true)] {
        session.feed(T + dt, &jtdx_status(on));
    }
    let out = session.tick(T + 2000);
    let [osn_outcome::Record::Call(c)] = out.as_slice() else { panic!("{out:?}") };
    assert_eq!(c.app, "companion/0.1+dxcall");
}

// On start the Companion looks back in the month's file for JTDX's last dial line, and for
// nothing else (owner, 2026-12-09): it sets the band, and nothing from it is sent.

#[test]
fn the_dial_lookback_takes_a_dial_line_and_nothing_else() {
    let mut j = JtdxAllTxt::new();
    for other in [
        "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n",
        "20261209_143100.034(0)  Transmitting 14.074 MHz + 1500Hz  FT8:  K1ABC W9XYZ EN52                     \n",
        "Counters: 1 2 3\n",
        "not a line JTDX writes\n",
        "20261209_143000  14.074 MHz  FT8",
    ] {
        assert!(!j.take_dial_line(other.as_bytes()), "{other:?}");
    }
    assert_eq!(read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n", T + 14), Ok(None), "no dial taken from a decode or a transmission");
    assert!(j.take_dial_line(b"20261209_143000  7.074 MHz  FT8\n"));
    let got = read(&mut j, "20261209_143045 -15  0.1 1234 ~ CQ K1ABC FN42\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { dial_hz: 7_074_000, .. })), "{got:?}");
}

#[test]
fn keeps_a_decodes_time_offset_and_audio_frequency() {
    let mut j = on_20m();
    let got = read(&mut j, "20261209_143052   7 -0.4  987 : Q0AAA Q0BBB +05\n", T + 14).unwrap();
    assert!(matches!(got, Some(AllTxtLine::Rx { dt, df: 987, .. }) if dt == -0.4), "{got:?}");
}

// Rev 54: a transmission keeps the audio offset JTDX writes on it.
#[test]
fn a_transmission_keeps_its_audio_offset() {
    let mut j = JtdxAllTxt::new();
    let re = read(&mut j, "20261209_143106.500(-0.25)  Retransmitting 14.074 MHz +1712Hz  FT8:  K1ABC W9XYZ R-12\n", T + 22);
    assert!(matches!(re, Ok(Some(AllTxtLine::Tx { df: Some(1712), .. }))), "{re:?}");
}
