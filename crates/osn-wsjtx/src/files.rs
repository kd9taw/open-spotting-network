//! Reads the two files WSJT-X writes: a line of ALL.TXT, and a record of wsjtx_log.adi.
//! The shapes are those of WSJT-X's own writers, `MainWindow::write_all` and
//! `LogBook::QSOToADIF` (WSJT-X 2.7 and 3.0 source, read 2026-12-09).
//!
//! These are parsers only: they are given bytes and never open a file. They are strict. A
//! line or record that does not fit gives `CannotRead`, never a guessed value.

use crate::band_of;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileError {
    /// Not whole yet: a line with no line end, or a record with no `<eor>`. Wait for more.
    Incomplete,
    /// Whole, but not shaped as WSJT-X writes it.
    CannotRead,
    /// A line WSJT-X writes about something other than a reception or a transmission
    /// (`Ck`, `Vf`). Readable, and of no use here.
    NotUsed,
}

/// One line of ALL.TXT.
#[derive(Debug, Clone, PartialEq)]
pub enum AllTxtLine {
    /// A decode. WSJT-X stamps it with the start of the slot it was heard in. `dt` is its time
    /// offset in seconds, `df` its audio frequency in Hz.
    Rx { slot_start: u64, dial_hz: u64, mode: String, snr: i32, dt: f32, df: u32, message: String },
    /// A transmission, stamped with the second it began, and its audio offset in Hz where
    /// the line gives one. A message changed while transmitting writes a second line in the
    /// same slot.
    Tx { t: u64, dial_hz: u64, mode: String, df: Option<u32>, message: String },
}

/// One logged contact from wsjtx_log.adi.
#[derive(Debug, Clone, PartialEq)]
pub struct LoggedQso {
    pub call: String,
    /// When the contact ended, in seconds since 1970.
    pub time_off: u64,
    pub band: &'static str,
    /// The dial frequency, when the record gives one.
    pub dial_hz: Option<u64>,
    /// `FT4` whether written as `MODE=FT4` or as `MODE=MFSK SUBMODE=FT4`.
    pub mode: String,
}

/// Reads one line of ALL.TXT, given with its line end.
///
/// The layout is `yyMMdd_hhmmss`, the dial in MHz, `Rx` or `Tx`, the mode, the report,
/// the time offset, the audio frequency, then the message. A `Tx` line carries a report
/// of 0 and an offset of 0.0, and its audio frequency is the transmit offset.
pub fn parse_all_txt_line(line: &[u8]) -> Result<AllTxtLine, FileError> {
    let Some(body) = line.strip_suffix(b"\n") else { return Err(FileError::Incomplete) };
    let body = std::str::from_utf8(body).map_err(|_| FileError::CannotRead)?;
    let mut rest = body.trim_end_matches('\r');
    let mut field = || {
        let s = rest.trim_start();
        let end = s.find(char::is_whitespace).unwrap_or(s.len());
        rest = &s[end..];
        Some(&s[..end]).filter(|f| !f.is_empty())
    };
    let (Some(t), Some(dial_hz), Some(direction)) =
        (field().and_then(all_txt_time), field().and_then(mhz_to_hz), field())
    else {
        return Err(FileError::CannotRead);
    };
    match direction {
        "Rx" | "Tx" => {}
        "Ck" | "Vf" => return Err(FileError::NotUsed),
        _ => return Err(FileError::CannotRead),
    }
    let parsed = (|| {
        let mode = field()?.to_string();
        let snr = field()?;
        let snr: i32 = digits(snr.strip_prefix('-').unwrap_or(snr)).then(|| snr.parse().ok())??;
        let dt = field()?;
        let audio_hz = field()?;
        if !(is_decimal(dt.strip_prefix('-').unwrap_or(dt)) && digits(audio_hz)) {
            return None;
        }
        Some((mode, snr, dt.parse().ok()?, audio_hz.parse().ok()?))
    })();
    let message = rest.trim().to_string();
    let Some((mode, snr, dt, df)) = parsed.filter(|_| !message.is_empty()) else {
        return Err(FileError::CannotRead);
    };
    Ok(if direction == "Rx" {
        AllTxtLine::Rx { slot_start: t, dial_hz, mode, snr, dt, df, message }
    } else {
        AllTxtLine::Tx { t, dial_hz, mode, df: Some(df), message }
    })
}

/// The decoder's marks on a decode's message, for live decodes and the history upload
/// alike. WSJT-X writes the message in `width` columns (37 from 2.0.0; 22 in 1.8 and 1.9),
/// puts `?` in the last of them when a decode is of low confidence, then a space and the
/// a-priori mark, `a1` to `a7` (decoder.f90, `a37,1x,a2`; read from WSJT-X 1.8.0 to
/// 3.3.0-beta13 source, 2026-12-11; the levels are FT8's 1 to 6 in ft8b.f90 and 7 in
/// ft8_decode.f90, FT4's 1 to 6 in ft4_decode.f90). WSJT-X writes `?` only on an a-priori decode; one
/// without the mark is taken too, as no message fills the columns and ends in `?`.
/// Gives the message without the marks, whether it was decoded with a-priori information,
/// and whether it was marked low confidence; `None` when what follows the columns is not a
/// mark, or no message is left. A message too short to reach the last column, free text
/// with a `?` in it, is the message as it is.
pub(crate) fn decoder_marks(text: &str, width: usize) -> Option<(String, bool, bool)> {
    if !text.is_ascii() {
        return None;
    }
    let (field, tail) = if text.len() > width { text.split_at(width) } else { (text, "") };
    let annotation = match tail {
        "" => "",
        tail => tail.strip_prefix(' ')?.trim_end(),
    };
    // `a` and the level, or `a` alone where a "\n" line end cost the digit (1.8, 1.9).
    let ap = match annotation.as_bytes() {
        [] => false,
        [b'a'] => true,
        [b'a', b'1'..=b'7'] => true,
        _ => return None,
    };
    let mut message = field.trim_end();
    let lowq = message.len() == width && message.ends_with('?');
    if lowq {
        message = message[..width - 1].trim_end();
    }
    is_message(message).then(|| (message.to_string(), ap, lowq))
}

/// Printable, and neither empty nor starting or ending with a space.
pub(crate) fn is_message(m: &str) -> bool {
    !m.is_empty() && !m.starts_with(' ') && !m.ends_with(' ') && m.bytes().all(|b| (b' '..=b'~').contains(&b))
}

/// Reads the first record in `bytes`, skipping the file's header if it comes first, whether
/// the header starts with text or with a tag.
/// Gives how many bytes the record takes, up to and including its `<eor>`, and what it says.
/// Gives 0 and `Incomplete` while no whole record is there yet.
pub fn parse_adif_record(bytes: &[u8]) -> (usize, Result<LoggedQso, FileError>) {
    let mut at = skip_space(bytes, 0);
    // A header is anything that starts with a character other than '<', up to `<eoh>`.
    if at < bytes.len() && bytes[at] != b'<' {
        match find_tag(bytes, at, b"<eoh>") {
            Some(end) => at = end,
            None => return (0, Err(FileError::Incomplete)),
        }
    }
    let mut fields: Vec<(String, &[u8])> = Vec::new();
    loop {
        at = skip_space(bytes, at);
        if at == bytes.len() {
            return (0, Err(FileError::Incomplete));
        }
        let Some(close) = bytes[at..].iter().position(|&b| b == b'>').map(|p| at + p) else {
            return (0, Err(FileError::Incomplete));
        };
        let tag = &bytes[at + 1..close];
        let parsed_tag = (bytes[at] == b'<').then(|| adif_tag(tag)).flatten();
        let Some((name, len)) = parsed_tag else {
            // Out of step: the record is unreadable. Step past its end, once it has one.
            return match find_tag(bytes, at, b"<eor>") {
                Some(end) => (end, Err(FileError::CannotRead)),
                None => (0, Err(FileError::Incomplete)),
            };
        };
        match len {
            None if name == "eor" => return (close + 1, logged_qso(&fields).ok_or(FileError::CannotRead)),
            // What came before was the header.
            None if name == "eoh" => {
                fields.clear();
                at = close + 1;
            }
            None => {
                return match find_tag(bytes, at + 1, b"<eor>") {
                    Some(end) => (end, Err(FileError::CannotRead)),
                    None => (0, Err(FileError::Incomplete)),
                }
            }
            Some(len) => {
                let Some(len) = value_len(&bytes[close + 1..], len) else { return (0, Err(FileError::Incomplete)) };
                fields.push((name, &bytes[close + 1..close + 1 + len]));
                at = close + 1 + len;
            }
        }
    }
}

/// How many bytes a value of length `n` takes at the start of `bytes`. ADIF counts bytes;
/// WSJT-X counts Qt characters, so "Jürgen" is 6 to it and 7 bytes. Read as bytes, a value
/// should be followed by a space, a tag or the end; when it is not, and `n` characters are,
/// the length was characters. `None` while too little has been written to tell.
fn value_len(bytes: &[u8], n: usize) -> Option<usize> {
    let ends_here = |at: usize| bytes.get(at).map(|&b| b.is_ascii_whitespace() || b == b'<');
    if bytes.get(..n)?.is_ascii() || ends_here(n)? {
        return Some(n);
    }
    // `n` characters, decoded leniently: the rest of the file may not be UTF-8.
    let mut at = 0;
    for _ in 0..n {
        let b = *bytes.get(at)?;
        at += match b {
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => 1,
        };
    }
    Some(if bytes.len() >= at && ends_here(at) == Some(true) { at } else { n })
}

/// A tag's name in lower case, and its length if it has one: `call:5` or `qso_date:8:D`.
fn adif_tag(tag: &[u8]) -> Option<(String, Option<usize>)> {
    let tag = std::str::from_utf8(tag).ok()?;
    let mut parts = tag.split(':');
    let name = parts.next().filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))?;
    let len = match parts.next() {
        None => None,
        Some(len) if digits(len) => Some(len.parse().ok()?),
        Some(_) => return None,
    };
    let typed = parts.next();
    if typed.is_some_and(|t| t.len() != 1 || !t.bytes().all(|b| b.is_ascii_alphabetic())) || parts.next().is_some() {
        return None;
    }
    Some((name.to_ascii_lowercase(), len))
}

fn logged_qso(fields: &[(String, &[u8])]) -> Option<LoggedQso> {
    // A field we use, as text. Given twice, the record cannot be read.
    let get = |name: &str| -> Option<Option<&str>> {
        let mut found = fields.iter().filter(|(n, _)| n == name);
        let first = found.next();
        if found.next().is_some() {
            return None;
        }
        match first {
            Some((_, v)) => Some(Some(std::str::from_utf8(v).ok()?.trim()).filter(|v| !v.is_empty())),
            None => Some(None),
        }
    };
    let call = get("call")??.to_string();
    let mode = get("mode")??;
    let mode = match get("submode")? {
        Some(sub) if mode.eq_ignore_ascii_case("MFSK") => sub,
        _ => mode,
    }
    .to_ascii_uppercase();
    let date = get("qso_date_off")??;
    let time = get("time_off")??;
    let time_off = adif_time(date, time)?;
    let dial_hz = match get("freq")? {
        Some(f) => Some(mhz_to_hz(f)?),
        None => None,
    };
    let named = match get("band")? {
        Some(b) => Some(band_named(b)?),
        None => None,
    };
    let band = match (dial_hz.map(band_of), named) {
        (Some(Some(by_freq)), Some(named)) if by_freq != named => return None,
        (Some(by_freq), _) => by_freq?,
        (None, named) => named?,
    };
    Some(LoggedQso { call, time_off, band, dial_hz, mode })
}

/// The band's name as `band_of` gives it, from an ADIF band such as `20M`.
fn band_named(name: &str) -> Option<&'static str> {
    const NAMES: [&str; 16] = ["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m", "4m", "2m", "1.25m", "70cm", "23cm"];
    NAMES.into_iter().find(|n| n.eq_ignore_ascii_case(name))
}

/// Where the case-insensitive `tag` ends, searching from `from`.
fn find_tag(bytes: &[u8], from: usize, tag: &[u8]) -> Option<usize> {
    bytes.get(from..)?.windows(tag.len()).position(|w| w.eq_ignore_ascii_case(tag)).map(|p| from + p + tag.len())
}

fn skip_space(bytes: &[u8], mut at: usize) -> usize {
    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
        at += 1;
    }
    at
}

pub(crate) fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) fn is_decimal(s: &str) -> bool {
    s.split_once('.').is_some_and(|(whole, frac)| digits(whole) && digits(frac))
}

/// MHz written as a decimal, such as `14.074` or `14.075200`, in Hz, without rounding.
pub(crate) fn mhz_to_hz(s: &str) -> Option<u64> {
    let (whole, frac) = s.split_once('.')?;
    if !digits(whole) || !digits(frac) || frac.len() > 6 || whole.len() > 6 {
        return None;
    }
    let frac: u64 = format!("{frac:0<6}").parse().ok()?;
    Some(whole.parse::<u64>().ok()? * 1_000_000 + frac)
}

/// ALL.TXT's `yyMMdd_hhmmss`, UTC, in seconds since 1970.
fn all_txt_time(s: &str) -> Option<u64> {
    let (date, time) = s.split_once('_')?;
    if date.len() != 6 || time.len() != 6 {
        return None;
    }
    unix(&format!("20{date}"), time)
}

/// ADIF's `yyyyMMdd` and `hhmmss` or `hhmm`, UTC, in seconds since 1970.
fn adif_time(date: &str, time: &str) -> Option<u64> {
    match time.len() {
        6 => unix(date, time),
        4 => unix(date, &format!("{time}00")),
        _ => None,
    }
}

/// `yyyyMMdd` and `hhmmss`, checked, in seconds since 1970.
pub(crate) fn unix(date: &str, time: &str) -> Option<u64> {
    if date.len() != 8 || time.len() != 6 || !digits(date) || !digits(time) {
        return None;
    }
    let n = |s: &str| s.parse::<i64>().ok();
    let (y, m, d) = (n(&date[..4])?, n(&date[4..6])?, n(&date[6..])?);
    let (hh, mm, ss) = (n(&time[..2])?, n(&time[2..4])?, n(&time[4..])?);
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let month_days = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&m) || d < 1 || d > month_days[(m - 1) as usize] || hh > 23 || mm > 59 || ss > 59 {
        return None;
    }
    // Howard Hinnant's days_from_civil.
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + hh * 3600 + mm * 60 + ss).ok()
}

/// What WSJT-X.ini or JTDX.ini says, from its `[Configuration]` group. Both programs use
/// the same keys. A key that is missing, empty or not shaped as expected gives `None`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProgramSettings {
    /// `MyCall`.
    pub my_call: Option<String>,
    /// `MyGrid`, as typed: it may be finer than four characters.
    pub my_grid: Option<String>,
    /// `UDPServer`: an address or a host name. Both programs default to 127.0.0.1.
    pub udp_server: Option<String>,
    /// `UDPServerPort`. Both programs default to 2237.
    pub udp_port: Option<u16>,
    /// JTDX only, `WriteDecodedALLTXT`: every decode is written to ALL.TXT when true (JTDX's
    /// default when the key is absent), only those holding my callsign when false.
    pub write_decoded: Option<bool>,
}

/// Reads the settings file WSJT-X and JTDX keep, in Qt's INI format.
pub fn parse_settings_ini(text: &str) -> ProgramSettings {
    let mut out = ProgramSettings::default();
    let mut in_configuration = false;
    for line in text.lines().map(|l| l.trim()) {
        if line.starts_with('[') {
            in_configuration = line == "[Configuration]";
            continue;
        }
        let Some((key, value)) = line.split_once('=').filter(|_| in_configuration) else { continue };
        let value = value.trim();
        let value = match value.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
            Some(quoted) => quoted,
            None => value,
        };
        if value.is_empty() || value.contains(['"', '\\']) {
            continue;
        }
        match key.trim() {
            "MyCall" => out.my_call = Some(value.to_string()),
            "MyGrid" => out.my_grid = Some(value.to_string()),
            "UDPServer" => out.udp_server = Some(value.to_string()),
            "UDPServerPort" => out.udp_port = value.parse().ok(),
            "WriteDecodedALLTXT" => {
                out.write_decoded = match value {
                    "true" => Some(true),
                    "false" => Some(false),
                    _ => None,
                }
            }
            _ => {}
        }
    }
    out
}
