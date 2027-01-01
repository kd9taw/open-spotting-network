//! Feeds what WSJT-X or JTDX decoded, from ALL.TXT lines or UDP datagrams, into a `heard`
//! builder. It reads what it is given and opens no file or socket of its own.

use std::collections::HashMap;

use osn_outcome::base_call;
use osn_outcome::heard::{HeardBatch, HeardBuilder, HeardDecode, PowerSrc, TxSent};

use crate::session::{slot_start_near, tx_slot, LIVE_S};
use crate::files::decoder_marks;
use crate::{band_of, parse, parse_text, AllTxtLine, Message, ProgramSettings, Text};

/// `message` with every Maidenhead locator of 6 characters or more in it cut to its
/// 4-character square (decision 210), so a transmitted message sent with a decode record
/// (decision 202) never gives a finer location than the default: `Q0TEST Q2DX JO22OI` is sent
/// `Q0TEST Q2DX JO22`, `QTH JO22OI45.` is sent `QTH JO22.`. A locator is a run of letters and
/// digits (between spaces or `.` `/` `+` `-` `?`) of two letters A-R, two digits, then pairs of
/// two letters A-X and two digits, ending in letters or digits, any case. A callsign can have
/// that shape (cty.dat: the RP Victory-Day calls, GB22GD, PA38MW/LH), so a run that is the base
/// call of `me`, my own callsign, or of `worked`, the call being worked, is kept (`RP80AB` in
/// `RP80AB/P`; never `JO22OI` in `JO22OI/Q0TEST`), and so is a hashed `<call>` word (free text
/// cannot hold a `<`). Any other locator run is cut, a callsign not being worked included (it
/// loses detail, never location; "JO22OI Q0TEST" can be free text). Anything else, spacing
/// included, is left as it is.
pub fn cut_locators(message: &str, me: &str, worked: &str) -> String {
    let kept: Vec<String> = [base_call(me), base_call(worked)].into_iter().filter(|c| !c.is_empty()).collect();
    message
        .split(' ')
        .map(|w| if w.starts_with('<') && w.ends_with('>') { w.to_string() } else { cut_word(w, &kept) })
        .collect::<Vec<_>>()
        .join(" ")
}

/// How long before my transmission a station decoded sending is still the one my message
/// calls: longer than any exchange takes to answer.
pub(crate) const WORKED_HEARD_S: u64 = 600;

/// The base call of the station my `message` calls (a standard message, word 2 my callsign).
/// Whether it is the call being worked is for the caller to say, by having decoded it sending.
pub(crate) fn called(message: &str, me: &str) -> Option<String> {
    match parse_text(message) {
        Text::Directed { to, from, .. } if base_call(&from) == base_call(me) => Some(base_call(&to)),
        _ => None,
    }
}

/// The base call of the station that sent a decoded `message`, when it names one.
pub(crate) fn decoded_sender(message: &str) -> Option<String> {
    match parse_text(message) {
        Text::Cq { from } | Text::Directed { from, .. } => Some(base_call(&from)),
        Text::Unknown => None,
    }
}

/// `w` with each run of letters and digits that is a locator of 6 characters or more cut to 4,
/// unless the run is one of the `kept` base calls.
fn cut_word(w: &str, kept: &[String]) -> String {
    let mut out = String::new();
    let mut rest = w;
    while !rest.is_empty() {
        let end = rest.find(|c: char| !c.is_ascii_alphanumeric()).unwrap_or(rest.len());
        let (run, tail) = rest.split_at(end);
        let cut = locator(run) && !kept.iter().any(|c| run.eq_ignore_ascii_case(c));
        out.push_str(if cut { &run[..4] } else { run });
        let next = tail.find(|c: char| c.is_ascii_alphanumeric()).unwrap_or(tail.len());
        out.push_str(&tail[..next]);
        rest = &tail[next..];
    }
    out
}

/// Two letters A-R, two digits, then one or more pairs, two letters A-X and two digits in turn.
pub(crate) fn locator(run: &str) -> bool {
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

/// How many programs' own transmitting is remembered. Their ids come from the network.
const PROGRAMS: usize = 16;

/// What the last UDP Status of one program said of my own transmitting.
enum Own {
    /// None has come yet: a transmission under way may have begun long before.
    Unknown,
    Silent,
    /// Under way, with the slot it is in, in half seconds, and the mode.
    Sending(u64, String),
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
    /// The DX call of the last UDP Status: the call being worked, when set.
    dx_call: String,
    /// Each station decoded sending in the last `WORKED_HEARD_S`, by base call: its latest slot.
    heard: HashMap<String, u64>,
    /// By the id of the program sending, the last heard from at the end: two programs may send
    /// to one port, and one's Status says nothing of the other's transmission.
    own: Vec<(String, Own)>,
    /// No slot a datagram places before this is used, as no line stamped before it is.
    floor: u64,
}

impl HeardReader {
    /// Decodes come from ALL.TXT; UDP only shows the program decoding or transmitting.
    pub fn new(builder: HeardBuilder) -> Self {
        Self { builder, station: None, whole: true, udp_decodes: false, unmarked: 0, power_w: None, dx_call: String::new(), heard: HashMap::new(), own: Vec::new(), floor: 0 }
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

    /// The moment the files are read from: a slot a datagram places before it is dropped,
    /// as a line of ALL.TXT stamped before it is.
    pub fn set_floor(&mut self, floor: u64) {
        self.floor = floor;
    }

    /// What was sent in the slot starting at `t`. The call being worked (decision 210) is the
    /// station my message calls when it was decoded sending in the `WORKED_HEARD_S` before,
    /// else the DX call the last Status gave.
    fn sent(&self, t: u64, message: Option<&str>, df: Option<u32>) -> TxSent {
        let me = self.builder.call();
        let msg = message.map(str::trim).filter(|m| !m.is_empty()).map(|m| {
            let heard = called(m, me).filter(|c| self.heard.get(c).is_some_and(|&h| h <= t && t <= h + WORKED_HEARD_S));
            cut_locators(m, me, heard.as_deref().unwrap_or(&self.dx_call))
        });
        TxSent { msg, df, power: self.power_w.map(|w| (w, PowerSrc::Typed)) }
    }

    /// A decode in the slot starting at `t`: its sender may be the call being worked.
    fn note_sender(&mut self, t: u64, message: &str) {
        if let Some(from) = decoded_sender(message) {
            self.heard.retain(|_, h| *h + WORKED_HEARD_S >= t);
            self.heard.insert(from, t);
        }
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
                self.note_sender(*slot_start, &msg);
                let d = HeardDecode { df: *df, snr: *snr, dt: *dt, msg, ap, lowq };
                self.builder.decoded(*slot_start, band, *dial_hz, mode, d);
            }
            AllTxtLine::Tx { t, dial_hz, mode, df, message } => {
                let Some(band) = band_of(*dial_hz) else { return };
                let slot = tx_slot(*t, mode) / 2;
                let sent = self.sent(slot, Some(message), *df);
                self.builder.transmitted_with(slot, band, *dial_hz, mode, sent);
            }
        }
    }

    /// What the last Status of the program `id` said. Past `PROGRAMS` of them, the one not heard
    /// from for longest is forgotten.
    fn own(&mut self, id: &str) -> &mut Own {
        let known = self.own.iter().position(|(i, _)| i == id).map(|at| self.own.remove(at));
        if known.is_none() && self.own.len() == PROGRAMS {
            self.own.remove(0);
        }
        self.own.push(known.unwrap_or_else(|| (id.to_string(), Own::Unknown)));
        &mut self.own.last_mut().expect("just pushed").1
    }

    /// The slot, in half seconds, of my transmission that a Status arriving at `now` from the
    /// program `id` shows, when the decodes come over UDP, so perhaps from another computer,
    /// whose clock this one may be behind. A transmission is placed once, by the Status that
    /// shows it begin, and keeps its slot until one says it ended. One seen to begin in the
    /// last 3 s of a slot (FT4: 2 s) is the next slot's: WSJT-X begins none after three
    /// quarters of a slot, 11.25 or 5.6 s in (mainwindow.cpp, `fTR < 0.75`). So FT8 is placed
    /// right up to 3 s behind, and FT4 up to 1.5 s, as `now` is in whole seconds. One not seen
    /// to begin, or that outlasts its slot (Tune), is placed by the clock alone.
    fn own_slot(&mut self, id: &str, now: u64, mode: &str) -> u64 {
        let (period, grace) = if mode == "FT4" { (15, 4) } else { (30, 6) };
        let own = self.own(id);
        let slot = match &*own {
            Own::Sending(slot, m) if m == mode && 2 * now < slot + period + grace => *slot,
            Own::Silent => (2 * now + grace) / period * period,
            _ => tx_slot(now, mode),
        };
        *own = Own::Sending(slot, mode.to_string());
        slot
    }

    /// One datagram from WSJT-X or JTDX, and the time it arrived.
    pub fn feed(&mut self, now: u64, datagram: &[u8]) {
        if !self.whole {
            return;
        }
        match parse(datagram) {
            Ok(Message::Status(s)) => {
                if !s.transmitting {
                    *self.own(&s.id) = Own::Silent;
                }
                let band = band_of(s.dial_hz).filter(|_| matches!(s.mode.as_str(), "FT8" | "FT4"));
                self.station = band.map(|band| (band, s.dial_hz, s.mode.clone()));
                let Some((band, dial, mode)) = self.station.clone() else { return };
                self.dx_call = s.dx_call.clone();
                if s.transmitting {
                    let slot = if self.udp_decodes { self.own_slot(&s.id, now, &mode) } else { tx_slot(now, &mode) } / 2;
                    if slot < self.floor {
                        return;
                    }
                    let sent = self.sent(slot, s.tx_message.as_deref(), Some(s.tx_df));
                    self.builder.transmitted_with(slot, band, dial, &mode, sent);
                } else if s.decoding {
                    let period = if mode == "FT4" { 15 } else { 30 };
                    let h = (2 * now).saturating_sub(decoding_lag_halves(&mode)) / period * period;
                    if h / 2 < self.floor {
                        return;
                    }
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
                self.note_sender(slot_start, &msg);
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
