//! Reads JTDX's ALL.TXT, `yyyyMM_ALL.TXT` in JTDX's folder, as JTDX 2.2.159 writes it
//! (source read 2026-12-09), into the same lines as WSJT-X's. Its log, wsjtx_log.adi, has
//! WSJT-X's layout and is read by `parse_adif_record`.
//!
//! JTDX's file differs from WSJT-X's in three ways that matter here:
//! - a decode line has no dial frequency. JTDX writes the dial on a line of its own when
//!   it starts and whenever the dial changes, and on each transmission line. So this reader
//!   keeps the last dial it read, and gives nothing for a decode until it knows one;
//! - a decode line is dated when it is written but timed by its slot, so the last slot of a
//!   day, written after midnight, carries the next day's date;
//! - a transmission line is timed to the millisecond, by JTDX's own corrected clock.

use crate::files::{digits, is_decimal, mhz_to_hz, unix};
use crate::{AllTxtLine, FileError};

/// Reads JTDX's ALL.TXT one line at a time, keeping the dial it last read.
#[derive(Debug, Default)]
pub struct JtdxAllTxt {
    dial_hz: Option<u64>,
}

impl JtdxAllTxt {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reads one line, given with its line end. `read_at` is when it was read, in seconds
    /// since 1970; it places a decode written just after midnight on the day before.
    /// Gives nothing for a dial line, or for a decode before any dial is known.
    pub fn read(&mut self, line: &[u8], read_at: u64) -> Result<Option<AllTxtLine>, FileError> {
        let Some(body) = line.strip_suffix(b"\n") else { return Err(FileError::Incomplete) };
        let body = std::str::from_utf8(body).map_err(|_| FileError::CannotRead)?.trim_end_matches('\r');
        if body.trim().is_empty() {
            return Err(FileError::CannotRead);
        }
        // The second and later lines of a debug entry, and the counters JTDX lists.
        if body.starts_with(char::is_whitespace) || body.starts_with("Counters:") {
            return Err(FileError::NotUsed);
        }
        let (stamp, rest) = body.split_once(char::is_whitespace).unwrap_or((body, ""));
        if stamp.contains('(') {
            let t = event_time(stamp).ok_or(FileError::CannotRead)?;
            let rest = rest.trim_start();
            // In debug mode the program and its version come first.
            let rest = if rest.starts_with("JTDX v") { rest.find(" Transmitting ").map_or(rest, |i| &rest[i + 1..]) } else { rest };
            let Some(tx) = rest.strip_prefix("Transmitting ").or_else(|| rest.strip_prefix("Retransmitting ")) else {
                return Err(FileError::NotUsed);
            };
            let (dial_hz, df, mode, message) = transmission(tx).ok_or(FileError::CannotRead)?;
            self.dial_hz = Some(dial_hz);
            return Ok(Some(AllTxtLine::Tx { t, dial_hz, mode, df: Some(df), message }));
        }
        let (date, time) = stamp.split_once('_').ok_or(FileError::CannotRead)?;
        if date.len() != 8 || !digits(date) || !digits(time) {
            return Err(FileError::CannotRead);
        }
        match time.len() {
            // JT65, JT9 and T10 decodes are timed to the minute.
            4 => return Err(FileError::NotUsed),
            6 => {}
            _ => return Err(FileError::CannotRead),
        }
        let mut words = rest.split_whitespace();
        if words.clone().nth(1) == Some("MHz") {
            let dial_hz = words.next().and_then(jtdx_mhz).ok_or(FileError::CannotRead)?;
            words.next();
            let mode = words.next();
            let tail = words.next();
            if unix(date, time).is_none() || mode.is_none() || tail.is_some_and(|w| w != "JTDX") {
                return Err(FileError::CannotRead);
            }
            self.dial_hz = Some(dial_hz);
            return Ok(None);
        }
        let (slot_start, mode, snr, dt, df, message) = decode(body, read_at).ok_or(FileError::CannotRead)?;
        Ok(self.dial_hz.map(|dial_hz| AllTxtLine::Rx { slot_start, dial_hz, mode, snr, dt, df, message }))
    }
}

impl JtdxAllTxt {
    /// Whether a dial is known, so that decodes are given.
    pub fn dial_known(&self) -> bool {
        self.dial_hz.is_some()
    }

    /// Takes the dial from `line` if it is a dial line, and from nothing else: never a
    /// decode or a transmission. For looking back, on start, for the last dial JTDX wrote.
    pub fn take_dial_line(&mut self, line: &[u8]) -> bool {
        let mut probe = JtdxAllTxt::new();
        // A dial line is the only line that gives nothing and sets the dial; its read time
        // is not used.
        let dial = match probe.read(line, 0) {
            Ok(None) => probe.dial_hz,
            _ => None,
        };
        self.dial_hz = dial.or(self.dial_hz);
        dial.is_some()
    }
}

/// `yyyyMMdd_hhmmss.zzz(offset)`, to the second.
fn event_time(stamp: &str) -> Option<u64> {
    let (time, offset) = stamp.split_once('(')?;
    let offset = offset.strip_suffix(')')?;
    if offset.is_empty() || !offset.bytes().all(|b| b.is_ascii_digit() || b".-+eE".contains(&b)) {
        return None;
    }
    let (date, clock) = time.split_once('_')?;
    let (hms, ms) = clock.split_once('.')?;
    (ms.len() == 3 && digits(ms)).then_some(())?;
    unix(date, hms)
}

/// `14.074 MHz + 1500Hz  FT8:  K1ABC W9XYZ EN52` (a retransmission writes `+1500Hz`).
fn transmission(text: &str) -> Option<(u64, u32, String, String)> {
    let mut rest = text;
    let mut word = || {
        let s = rest.trim_start();
        let end = s.find(char::is_whitespace).unwrap_or(s.len());
        rest = &s[end..];
        Some(&s[..end]).filter(|w| !w.is_empty())
    };
    let dial_hz = jtdx_mhz(word()?)?;
    (word()? == "MHz").then_some(())?;
    let offset = match word()? {
        "+" => word()?,
        w => w.strip_prefix('+')?,
    };
    let offset = offset.strip_suffix("Hz").filter(|o| digits(o))?.parse().ok()?;
    let mode = word()?.strip_suffix(':').filter(|m| !m.is_empty())?.to_string();
    let message = rest.trim().to_string();
    (!message.is_empty()).then_some((dial_hz, offset, mode, message))
}

/// MHz as Qt prints a number to 12 digits: `14.074`, `7.0475`, or `28` for a whole one.
fn jtdx_mhz(s: &str) -> Option<u64> {
    if s.contains('.') {
        mhz_to_hz(s)
    } else {
        (digits(s) && s.len() <= 6).then(|| s.parse::<u64>().ok().map(|m| m * 1_000_000)).flatten()
    }
}

/// A decode: the write date and `hhmmss`, then the decoder's own line in fixed columns,
/// `snr` (4), `dt` (5), audio Hz (5), ` ~ ` (FT8) or ` : ` (FT4), the message in 26
/// columns, and one column JTDX uses to mark how it decoded.
fn decode(body: &str, read_at: u64) -> Option<(u64, String, i32, f32, u32, String)> {
    if !body.is_ascii() || body.len() < 33 || body.len() > 59 {
        return None;
    }
    let col = |a: usize, b: usize| body[a..b].trim();
    let written = unix(&body[0..8], &body[9..15])?;
    let snr = col(15, 19);
    let snr: i32 = digits(snr.strip_prefix('-').unwrap_or(snr)).then(|| snr.parse().ok())??;
    let (dt, df) = (col(19, 24), col(24, 29));
    if !is_decimal(dt.strip_prefix('-').unwrap_or(dt)) || !digits(df) || &body[29..30] != " " || &body[31..32] != " " {
        return None;
    }
    let (dt, df): (f32, u32) = (dt.parse().ok()?, df.parse().ok()?);
    let mode = match &body[30..31] {
        "~" => "FT8",
        ":" => "FT4",
        _ => return None,
    };
    let message = body[32..body.len().min(58)].trim_end().to_string();
    if message.is_empty() || message.starts_with(' ') {
        return None;
    }
    // No decode is written more than a minute after its slot: one dated later is the last
    // slot of the day before.
    let slot_start = if written > read_at + 60 { written.checked_sub(86_400)? } else { written };
    Some((slot_start, mode.to_string(), snr, dt, df, message))
}
