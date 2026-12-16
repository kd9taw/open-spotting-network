//! Feeds what WSJT-X or JTDX decoded, from ALL.TXT lines or UDP datagrams, into a `heard`
//! builder. It reads what it is given and opens no file or socket of its own.

use osn_outcome::heard::{HeardBatch, HeardBuilder, HeardDecode, PowerSrc, TxSent};

use crate::session::{slot_start_near, tx_slot, LIVE_S};
use crate::files::decoder_marks;
use crate::{band_of, parse, parse_text, AllTxtLine, Message, ProgramSettings, Text};

/// `message` with every 6-character Maidenhead locator in it cut to its 4-character square
/// (decision 210), so a transmitted message sent with a decode record (decision 202) never
/// gives a finer location than the default: `Q0TEST Q2DX JO22OI` is sent `Q0TEST Q2DX JO22`.
/// A word is cut only when it is a locator, two letters A-R, two digits, two letters A-X,
/// and does not stand where the message names a station: the first two words of a message
/// to a station, or the station of a CQ, which a callsign shaped as a locator can be.
/// Anything else, spacing included, is left as it is.
pub fn cut_locators(message: &str) -> String {
    let named: Vec<usize> = match parse_text(message) {
        Text::Directed { .. } => vec![0, 1],
        Text::Cq { from } => message.split_whitespace().position(|w| w.trim_matches(|c| c == '<' || c == '>').eq_ignore_ascii_case(&from)).into_iter().collect(),
        Text::Unknown => Vec::new(),
    };
    let locator = |w: &str| {
        let b = w.to_ascii_uppercase().into_bytes();
        b.len() == 6
            && b[..2].iter().all(|c| (b'A'..=b'R').contains(c))
            && b[2..4].iter().all(u8::is_ascii_digit)
            && b[4..].iter().all(|c| (b'A'..=b'X').contains(c))
    };
    let mut word = 0;
    message
        .split(' ')
        .map(|w| {
            if w.is_empty() {
                return w;
            }
            word += 1;
            if locator(w) && !named.contains(&(word - 1)) { &w[..4] } else { w }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// WSJT-X starts decoding an FT8 slot about 12 s in (FT4: about 5 s), and may finish a few
/// seconds after the slot ends. A Status saying it is decoding belongs to the slot that
/// started this long before it, rounded down to the slot grid.
fn decoding_lag_halves(mode: &str) -> u64 {
    if mode == "FT4" { 6 } else { 12 }
}

pub struct HeardReader {
    builder: HeardBuilder,
    /// Dial and mode from the last UDP Status, when it was FT8 or FT4 on a band.
    station: Option<(&'static str, u64, String)>,
    /// False while the program writes only decodes holding my callsign (decision 139).
    whole: bool,
    /// Decodes come from UDP Decode messages, not from ALL.TXT. One source only, so a decode
    /// both written and broadcast is sent once.
    udp_decodes: bool,
    /// Decodes dropped because the text after the message was not a decoder's mark.
    unmarked: u64,
    /// The power the operator typed, given on transmitting slots while what was sent is.
    power_w: Option<f64>,
}

impl HeardReader {
    /// Decodes come from ALL.TXT; UDP only shows the program decoding or transmitting.
    pub fn new(builder: HeardBuilder) -> Self {
        Self { builder, station: None, whole: true, udp_decodes: false, unmarked: 0, power_w: None }
    }

    /// Decodes come from UDP, for a client that reads no files; ALL.TXT's decodes are left out.
    pub fn from_udp(builder: HeardBuilder) -> Self {
        Self { udp_decodes: true, ..Self::new(builder) }
    }

    /// How many slots were dropped for lying outside the times the server takes.
    pub fn out_of_window(&self) -> u64 {
        self.builder.out_of_window()
    }

    /// How many decodes were dropped for marks that are not the decoder's, or for a value
    /// outside a range the server checks. A dropped decode's slot is still known to hold a
    /// decode; if no other decode for it comes, the slot is also counted, once, in
    /// `missing_decodes`: this counts decodes, that counts slots.
    pub fn unreadable(&self) -> u64 {
        self.unmarked + self.builder.unfit()
    }

    /// How many slots known to hold a decode (from UDP, or from a dropped decode) were
    /// dropped, no decode for them sent.
    pub fn missing_decodes(&self) -> u64 {
        self.builder.missing_decodes()
    }

    fn marks(&mut self, text: &str) -> Option<(String, bool, bool)> {
        let marks = decoder_marks(text, 37);
        self.unmarked += u64::from(marks.is_none());
        marks
    }

    /// What the decoding program's settings file says. A JTDX writing only the decodes that
    /// hold my callsign gives a false picture, so nothing is sent while it does, and what was
    /// held is dropped.
    pub fn program_settings(&mut self, settings: &ProgramSettings) {
        self.whole = settings.write_decoded != Some(false);
        if !self.whole {
            self.builder.clear();
        }
    }

    /// Whether my transmitting slots carry what was sent (decision 202): the message, its
    /// locator cut to four characters (decision 210), the audio offset, and `power_w`, the
    /// power the operator typed. The Companion turns it on only while "Send contact outcomes"
    /// is on (decision 212); off, what is held and not yet given is dropped.
    pub fn set_tx_text(&mut self, on: bool, power_w: Option<f64>) {
        self.builder.set_tx_text(on);
        self.power_w = power_w;
    }

    fn sent(&self, message: Option<&str>, df: Option<u32>) -> TxSent {
        let msg = message.map(str::trim).filter(|m| !m.is_empty()).map(cut_locators);
        TxSent { msg, df, power: self.power_w.map(|w| (w, PowerSrc::Typed)) }
    }

    /// One line of ALL.TXT.
    pub fn feed_line(&mut self, line: &AllTxtLine) {
        if !self.whole {
            return;
        }
        match line {
            AllTxtLine::Rx { slot_start, dial_hz, mode, snr, dt, df, message } => {
                let Some(band) = band_of(*dial_hz).filter(|_| !self.udp_decodes) else { return };
                let Some((msg, ap, lowq)) = self.marks(message) else {
                    // Dropped, it still shows the slot was decoded: never inferred empty.
                    self.builder.decode_seen(*slot_start, band, *dial_hz, mode);
                    return;
                };
                let d = HeardDecode { df: *df, snr: *snr, dt: *dt, msg, ap, lowq };
                self.builder.decoded(*slot_start, band, *dial_hz, mode, d);
            }
            AllTxtLine::Tx { t, dial_hz, mode, df, message } => {
                let Some(band) = band_of(*dial_hz) else { return };
                let sent = self.sent(Some(message), *df);
                self.builder.transmitted_with(tx_slot(*t, mode) / 2, band, *dial_hz, mode, sent);
            }
        }
    }

    /// One datagram from WSJT-X or JTDX, and the time it arrived.
    pub fn feed(&mut self, now: u64, datagram: &[u8]) {
        if !self.whole {
            return;
        }
        match parse(datagram) {
            Ok(Message::Status(s)) => {
                let band = band_of(s.dial_hz).filter(|_| matches!(s.mode.as_str(), "FT8" | "FT4"));
                self.station = band.map(|band| (band, s.dial_hz, s.mode.clone()));
                let Some((band, dial, mode)) = self.station.clone() else { return };
                if s.transmitting {
                    let sent = self.sent(s.tx_message.as_deref(), Some(s.tx_df));
                    self.builder.transmitted_with(tx_slot(now, &mode) / 2, band, dial, &mode, sent);
                } else if s.decoding {
                    let period = if mode == "FT4" { 15 } else { 30 };
                    let h = (2 * now).saturating_sub(decoding_lag_halves(&mode)) / period * period;
                    self.builder.listened(h / 2, band, dial, &mode);
                }
            }
            Ok(Message::Decode(d)) => {
                let Some((band, dial, mode)) = &self.station else { return };
                let slot_start = slot_start_near(now, d.time_of_day);
                // One played back from a recording is not what the radio hears now.
                if !(slot_start <= now + 2 && now <= slot_start + LIVE_S) {
                    return;
                }
                self.builder.decode_seen(slot_start, band, *dial, mode);
                if !self.udp_decodes {
                    return;
                }
                let (band, dial, mode) = (*band, *dial, mode.clone());
                let Some((msg, ap, lowq)) = self.marks(&d.message) else { return };
                let h = HeardDecode { df: d.df, snr: d.snr, dt: d.dt, msg, ap, lowq: lowq || d.low_confidence };
                self.builder.decoded(slot_start, band, dial, &mode, h);
            }
            _ => {}
        }
    }

    /// The batches due; see `HeardBuilder::tick`.
    pub fn tick(&mut self, now: u64) -> Vec<HeardBatch> {
        if !self.whole {
            return Vec::new();
        }
        self.builder.tick(now)
    }
}
