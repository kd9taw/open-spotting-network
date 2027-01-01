//! Reads the UDP messages WSJT-X broadcasts. The layout is the one documented in WSJT-X's
//! `NetworkMessage.hpp` (read 2026-12-04): big-endian, a magic number, a schema number,
//! a message type, then fields as Qt's QDataStream writes them. It also reads the files
//! WSJT-X writes, ALL.TXT and wsjtx_log.adi, and those of JTDX, from bytes it is given.
//!
//! This crate only listens. It has no code that builds a message for WSJT-X, so it cannot
//! key a transmitter, halt one, or change what WSJT-X sends.

mod files;
mod heard;
mod history;
mod history_parts;
mod jtdx;
mod session;
pub use files::{parse_adif_record, parse_all_txt_line, parse_settings_ini, AllTxtLine, FileError, LoggedQso, ProgramSettings};
pub use heard::{cut_locators, HeardReader};
pub use history::{civil_date, sender as tx_sender, sender_known as tx_sender_known, DayStation, HistoryCounts, HistoryDay, HistoryDays, HistoryDecode, HistoryLine, HistoryReader, HistoryTx, Layout};
pub use history_parts::{day_parts, DayPart, GridBook, Today};
pub use jtdx::JtdxAllTxt;
pub use session::Session;

const MAGIC: u32 = 0xadbc_cbda;

#[derive(Debug, PartialEq)]
pub enum Error {
    /// Not a WSJT-X datagram at all.
    NotWsjtx,
    /// A WSJT-X datagram that ends before a field it must have.
    Short,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Status {
    /// The program that sent it: "WSJT-X", "JTDX", or "WSJT-X - xxx" for a named instance.
    pub id: String,
    pub dial_hz: u64,
    pub mode: String,
    pub dx_call: String,
    pub tx_enabled: bool,
    pub transmitting: bool,
    /// WSJT-X's decoder is at work.
    pub decoding: bool,
    pub de_call: String,
    pub de_grid: String,
    /// The transmit audio offset, Hz ("Tx DF").
    pub tx_df: u32,
    /// What is being sent. Absent from versions of WSJT-X that predate the field.
    pub tx_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Decode {
    /// Seconds since midnight UTC.
    pub time_of_day: u32,
    pub snr: i32,
    /// Time offset, seconds.
    pub dt: f32,
    /// Audio frequency, Hz.
    pub df: u32,
    pub message: String,
    /// The decoder marked it low confidence. Absent from older versions: false.
    pub low_confidence: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QsoLogged {
    /// Seconds since 1970.
    pub time_off: u64,
    pub time_on: u64,
    pub dx_call: String,
    pub dial_hz: u64,
    pub mode: String,
    /// As the operator typed it in WSJT-X's log window. Often empty.
    pub tx_power: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    Status(Status),
    Decode(Decode),
    QsoLogged(QsoLogged),
    /// A type this crate has no use for, by number.
    Other(u32),
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8], Error> {
        if self.0.len() < n {
            return Err(Error::Short);
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(head)
    }
    fn u8(&mut self) -> Result<u8, Error> {
        Ok(self.take(1)?[0])
    }
    fn bool(&mut self) -> Result<bool, Error> {
        Ok(self.u8()? != 0)
    }
    fn u32(&mut self) -> Result<u32, Error> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().expect("four bytes")))
    }
    fn u64(&mut self) -> Result<u64, Error> {
        Ok(u64::from_be_bytes(self.take(8)?.try_into().expect("eight bytes")))
    }
    /// A length and that many bytes. A length of all ones is Qt's null string.
    fn str(&mut self) -> Result<String, Error> {
        let len = self.u32()?;
        if len == u32::MAX {
            return Ok(String::new());
        }
        Ok(String::from_utf8_lossy(self.take(len as usize)?).into_owned())
    }
    /// A QDateTime as seconds since 1970. WSJT-X sends UTC; an offset, if given, is applied.
    fn datetime(&mut self) -> Result<u64, Error> {
        let julian_day = self.u64()? as i64;
        let ms = self.u32()? as i64;
        let offset = if self.u8()? == 2 { self.u32()? as i32 as i64 } else { 0 };
        Ok(((julian_day - 2_440_588) * 86_400 + ms / 1000 - offset).max(0) as u64)
    }
    fn skip(&mut self, n: usize) -> Result<(), Error> {
        self.take(n).map(|_| ())
    }
}

pub fn parse(datagram: &[u8]) -> Result<Message, Error> {
    let mut r = Reader(datagram);
    if r.u32().map_err(|_| Error::NotWsjtx)? != MAGIC {
        return Err(Error::NotWsjtx);
    }
    let _schema = r.u32()?;
    let kind = r.u32()?;
    let id = r.str()?;
    Ok(match kind {
        1 => {
            let dial_hz = r.u64()?;
            let mode = r.str()?;
            let dx_call = r.str()?;
            let _report = r.str()?;
            let _tx_mode = r.str()?;
            let tx_enabled = r.bool()?;
            let transmitting = r.bool()?;
            let decoding = r.bool()?;
            r.skip(4)?; // Rx DF
            let tx_df = r.u32()?;
            let de_call = r.str()?;
            let de_grid = r.str()?;
            // Everything after this was added over the years, so any of it may be missing.
            let tx_message = (|| {
                let _dx_grid = r.str()?;
                let _watchdog = r.bool()?;
                let _sub_mode = r.str()?;
                let _fast = r.bool()?;
                r.skip(1 + 4 + 4)?; // special operation mode, frequency tolerance, T/R period
                let _configuration = r.str()?;
                r.str()
            })()
            .ok();
            Message::Status(Status { id, dial_hz, mode, dx_call, tx_enabled, transmitting, decoding, de_call, de_grid, tx_df, tx_message })
        }
        2 => {
            let _new = r.bool()?;
            let time_of_day = r.u32()? / 1000;
            let snr = r.u32()? as i32;
            let dt = f64::from_bits(r.u64()?) as f32;
            let df = r.u32()?;
            let _mode = r.str()?;
            let message = r.str()?;
            let low_confidence = r.bool().unwrap_or(false);
            Message::Decode(Decode { time_of_day, snr, dt, df, message, low_confidence })
        }
        5 => {
            let time_off = r.datetime()?;
            let dx_call = r.str()?;
            let _dx_grid = r.str()?;
            let dial_hz = r.u64()?;
            let mode = r.str()?;
            let _sent = r.str()?;
            let _received = r.str()?;
            let tx_power = r.str()?;
            let _comments = r.str()?;
            let _name = r.str()?;
            let time_on = r.datetime()?;
            Message::QsoLogged(QsoLogged { time_off, time_on, dx_call, dial_hz, mode, tx_power })
        }
        other => Message::Other(other),
    })
}

/// What an FT8 or FT4 message says about who is talking to whom.
#[derive(Debug, Clone, PartialEq)]
pub enum Text {
    Cq { from: String },
    /// `end` is set when the message closes the exchange: RR73, RRR or 73.
    Directed { to: String, from: String, end: bool },
    /// Free text, a hashed callsign with no name behind it, or anything else.
    Unknown,
}

fn callsign(token: &str) -> Option<String> {
    let t = token.trim_matches(|c| c == '<' || c == '>');
    let shaped = (3..=11).contains(&t.len())
        && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '/')
        && t.chars().any(|c| c.is_ascii_alphabetic())
        && t.chars().any(|c| c.is_ascii_digit());
    shaped.then(|| t.to_ascii_uppercase())
}

pub fn parse_text(message: &str) -> Text {
    let tokens: Vec<&str> = message.split_whitespace().collect();
    match tokens.as_slice() {
        ["CQ", rest @ ..] => match rest.iter().find_map(|t| callsign(t)) {
            Some(from) => Text::Cq { from },
            None => Text::Unknown,
        },
        [to, from, rest @ ..] => match (callsign(to), callsign(from)) {
            (Some(to), Some(from)) => Text::Directed { to, from, end: matches!(rest, ["RR73" | "RRR" | "73"]) },
            _ => Text::Unknown,
        },
        _ => Text::Unknown,
    }
}

/// The band a dial frequency is in, named as the PSKReporter feed names it.
pub fn band_of(dial_hz: u64) -> Option<&'static str> {
    const BANDS: [(u64, u64, &str); 16] = [
        (1_800, 2_000, "160m"), (3_500, 4_000, "80m"), (5_250, 5_450, "60m"), (7_000, 7_300, "40m"),
        (10_100, 10_150, "30m"), (14_000, 14_350, "20m"), (18_068, 18_168, "17m"), (21_000, 21_450, "15m"),
        (24_890, 24_990, "12m"), (28_000, 29_700, "10m"), (50_000, 54_000, "6m"), (70_000, 70_500, "4m"),
        (144_000, 148_000, "2m"), (222_000, 225_000, "1.25m"), (420_000, 450_000, "70cm"), (1_240_000, 1_300_000, "23cm"),
    ];
    let khz = dial_hz / 1000;
    BANDS.iter().find(|(lo, hi, _)| (*lo..=*hi).contains(&khz)).map(|b| b.2)
}
