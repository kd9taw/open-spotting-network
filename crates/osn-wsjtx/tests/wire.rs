mod common;
use common::*;
use osn_wsjtx::{band_of, parse, parse_text, Message, Text};

#[test]
fn reads_a_status_message() {
    let bytes = status(StatusFields { dx_call: "K1ABC", tx_enabled: true, transmitting: true, tx_message: Some("K1ABC W9XYZ EN52"), ..Default::default() });
    let Message::Status(s) = parse(&bytes).unwrap() else { panic!("not a status") };
    assert_eq!((s.dial_hz, s.mode.as_str(), s.dx_call.as_str()), (14_074_000, "FT8", "K1ABC"));
    assert!(s.tx_enabled && s.transmitting);
    assert_eq!((s.de_call.as_str(), s.de_grid.as_str()), ("W9XYZ", "EN52wa"));
    assert_eq!(s.tx_message.as_deref(), Some("K1ABC W9XYZ EN52"));
    assert_eq!(s.tx_df, 1200, "Tx DF, the transmit audio offset (rev 54)");
}

#[test]
fn reads_a_status_from_a_version_that_sends_no_transmitted_text() {
    let bytes = status(StatusFields { dx_call: "K1ABC", transmitting: true, tx_message: None, ..Default::default() });
    let Message::Status(s) = parse(&bytes).unwrap() else { panic!() };
    assert_eq!(s.tx_message, None);
    assert_eq!(s.dx_call, "K1ABC");
}

#[test]
fn reads_a_decode() {
    let Message::Decode(d) = parse(&decode(13 * 3600 + 45, -17, "W9XYZ K1ABC -05")).unwrap() else { panic!() };
    assert_eq!((d.time_of_day, d.snr, d.message.as_str()), (13 * 3600 + 45, -17, "W9XYZ K1ABC -05"));
}

#[test]
fn reads_a_decodes_time_offset_and_audio_frequency() {
    // The common builder writes a delta time of 0.3 s and an audio offset of 1234 Hz.
    let Message::Decode(d) = parse(&decode(13 * 3600 + 45, -17, "Q0AAA Q0BBB -05")).unwrap() else { panic!() };
    assert_eq!((d.dt, d.df), (0.3, 1234));
}

#[test]
fn reads_a_logged_contact_with_its_own_times_and_power() {
    let bytes = qso_logged(1_796_400_090, "K1ABC", 14_074_000, "FT8", "25", 1_796_400_000);
    let Message::QsoLogged(q) = parse(&bytes).unwrap() else { panic!() };
    assert_eq!((q.time_off, q.time_on), (1_796_400_090, 1_796_400_000));
    assert_eq!((q.dx_call.as_str(), q.dial_hz, q.mode.as_str(), q.tx_power.as_str()), ("K1ABC", 14_074_000, "FT8", "25"));
}

#[test]
fn other_message_types_are_named_and_ignored() {
    let mut p = Packet::new(0);
    p.u32(3).str("2.7.0").str("abc123");
    assert!(matches!(parse(&p.0).unwrap(), Message::Other(0)));
}

#[test]
fn refuses_what_is_not_a_wsjtx_message() {
    assert!(parse(b"hello").is_err());
    assert!(parse(&[0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 3, 0, 0, 0, 1]).is_err());
}

#[test]
fn a_datagram_cut_short_anywhere_never_panics() {
    for full in [
        status(StatusFields { dx_call: "K1ABC", tx_message: Some("K1ABC W9XYZ EN52"), ..Default::default() }),
        decode(100, -3, "CQ K1ABC FN42"),
        qso_logged(1_796_400_090, "K1ABC", 14_074_000, "FT8", "25", 1_796_400_000),
    ] {
        for cut in 0..full.len() {
            let _ = parse(&full[..cut]);
        }
    }
    // A string length far beyond the datagram.
    let mut p = Packet::new(2);
    p.bool(true).u32(0).i32(0).f64(0.0).u32(0).str("~").u32(0x7fff_ffff);
    assert!(parse(&p.0).is_err());
}

#[test]
fn reads_who_a_message_is_from_and_to() {
    assert_eq!(parse_text("K1ABC W9XYZ EN52"), Text::Directed { to: "K1ABC".into(), from: "W9XYZ".into(), end: false });
    assert_eq!(parse_text("K1ABC W9XYZ R-12"), Text::Directed { to: "K1ABC".into(), from: "W9XYZ".into(), end: false });
    assert_eq!(parse_text("<K1ABC> W9XYZ/P RR73"), Text::Directed { to: "K1ABC".into(), from: "W9XYZ/P".into(), end: true });
    for last in ["RRR", "73"] {
        assert!(matches!(parse_text(&format!("K1ABC W9XYZ {last}")), Text::Directed { end: true, .. }));
    }
    assert!(matches!(parse_text("K1ABC W9XYZ R73"), Text::Directed { end: false, .. }));
    assert_eq!(parse_text("CQ K1ABC FN42"), Text::Cq { from: "K1ABC".into() });
    assert_eq!(parse_text("CQ DX K1ABC FN42"), Text::Cq { from: "K1ABC".into() });
    assert_eq!(parse_text("CQ POTA K1ABC"), Text::Cq { from: "K1ABC".into() });
    assert_eq!(parse_text("TNX BOB 73 GL"), Text::Unknown);
    assert_eq!(parse_text(""), Text::Unknown);
}

#[test]
fn names_the_band_as_the_feed_does() {
    assert_eq!(band_of(14_074_000), Some("20m"));
    assert_eq!(band_of(7_074_000), Some("40m"));
    assert_eq!(band_of(50_313_000), Some("6m"));
    assert_eq!(band_of(1_840_000), Some("160m"));
    assert_eq!(band_of(144_174_000), Some("2m"));
    assert_eq!(band_of(12_345_678), None);
}
