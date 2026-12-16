//! Feeds what WSJT-X or JTDX decoded, from ALL.TXT lines or UDP datagrams, into a `heard`
//! builder. It reads what it is given and opens no file or socket of its own.

use osn_outcome::base_call;
use osn_outcome::heard::{HeardBatch, HeardBuilder, HeardDecode, PowerSrc, TxSent};

use crate::session::{slot_start_near, tx_slot, LIVE_S};
use crate::files::decoder_marks;
use crate::{band_of, parse, AllTxtLine, Message, ProgramSettings};

/// `message` with every Maidenhead locator of 6 characters or more in it cut to its
/// 4-character square (decision 210), so a transmitted message sent with a decode record
/// (decision 202) never gives a finer location than the default: `Q0TEST Q2DX JO22OI` is sent
/// `Q0TEST Q2DX JO22`, `QTH JO22OI45.` is sent `QTH JO22.`. A locator is a run of letters and
/// digits (between spaces or `.` `/` `+` `-` `?`) of two letters A-R, two digits, then pairs of
/// two letters A-X and two digits, ending in letters or digits, any case. Spared only where
/// FT8's grammar makes the word a callsign: `me`, my callsign, wherever it stands, and the
/// first word of a message whose second word is mine, the station I call. A callsign
/// elsewhere shaped as a locator is cut too: it loses detail, never location. Anything else,
/// spacing included, is left as it is.
pub fn cut_locators(message: &str, me: &str) -> String {
    let me = base_call(me);
    let is_me = |w: &str| !me.is_empty() && base_call(w) == me;
    let called = message.split_whitespace().nth(1).is_some_and(is_me);
    let mut word = 0;
    message
        .split(' ')
        .map(|w| {
            if w.is_empty() {
                return String::new();
            }
            word += 1;
            if is_me(w) || (word == 1 && called) { w.to_string() } else { cut_word(w) }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// `w` with each run of letters and digits that is a locator of 6 characters or more cut to 4.
fn cut_word(w: &str) -> String {
    let mut out = String::new();
    let mut rest = w;
    while !rest.is_empty() {
        let end = rest.find(|c: char| !c.is_ascii_alphanumeric()).unwrap_or(rest.len());
        let (run, tail) = rest.split_at(end);
        out.push_str(if locator(run) { &run[..4] } else { run });
        let next = tail.find(|c: char| c.is_ascii_alphanumeric()).unwrap_or(tail.len());
        out.push_str(&tail[..next]);
        rest = &tail[next..];
    }
    out
}

/// Two letters A-R, two digits, then one or more pairs, two letters A-X and two digits in turn.
fn locator(run: &str) -> bool {
    let b = run.to_ascii_uppercase().into_bytes();
    b.len() >= 6
        && b.len() % 2 == 0
        && b[..2].iter().all(|c| (b'A'..=b'R').contains(c))
        && b[2..4].iter().all(u8::is_ascii_digit)
        && b[4..].chunks(2).enumerate().all(|(i, p)| if i % 2 == 0 { p.iter().all(|c| (b'A'..=b'X').contains(c)) } else { p.iter().all(u8::is_ascii_digit) })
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
        let msg = message.map(str::trim).filter(|m| !m.is_empty()).map(|m| cut_locators(m, self.builder.call()));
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
