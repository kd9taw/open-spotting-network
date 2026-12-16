//! Reads old ALL.TXT files for the history upload: every line layout WSJT-X and JTDX have
//! written for FT8 and FT4, from their source, read 2026-12-11:
//!
//! - WSJT-X 1.8.0 to 2.0.0 (https://git.code.sf.net/p/wsjt/wsjtx, tags wsjtx-1.8.0,
//!   wsjtx-1.9.1, wsjtx-2.0.0): `MainWindow::readFromStdout` appends the decoder's own line,
//!   `format(i6.6,i4,f5.1,i5,' ~ ',1x,a22,1x,a2)` in 1.8, the same with `a37` for a
//!   DXpedition message in 1.9 and for every message in 2.0.0 (`lib/decoder.f90`,
//!   `ft8_decoded`). 1.8 and 1.9 write `t.mid(0,n-2)`, untrimmed, which on a "\n"-only system
//!   also cuts the line's last character; 2.0.0 writes it trimmed. Date and dial are on header
//!   lines, `yyyy-MM-dd hh:mm  14.074 MHz  FT8`, written at start, when a decode's time of day
//!   is below the last one (a new day), and when the dial changes below 30 MHz only.
//!   Transmissions: `write_transmit_entry`, `yyMMdd_hhmmss  Transmitting 14.074 MHz  FT8:  msg`,
//!   stamped with the slot start. So a decode's dial may be stale: a move to 30 MHz or above
//!   writes nothing. The dial is proven (decision 206) when it is below 30 MHz and the next
//!   line with a dial is a transmission on that same dial, stamped after the decodes, with no
//!   header between: in FT8 a move away and back writes a header, as every dial change updates
//!   `m_lastDialFreq` and a change below 30 MHz is written (`MainWindow::handle_transceiver_update`,
//!   the same in 1.8.0, 1.9.1 and 2.0.0, read 2026-12-16). Two exceptions there are accepted
//!   as very unlikely: in WSPR mode a change updates `m_lastDialFreq` but writes no header,
//!   and in MSK144 with "Tx CQ" ticked a change does neither; a stale FT8 decode through
//!   either needs a silent move away (FT8 at or above 30 MHz without transmitting), then the
//!   dial set back by hand in that mode and FT8 resumed without a retune. WSPR leaves nothing
//!   in ALL.TXT, so the file cannot show it. The reader holds such decodes until then and gives
//!   them with the transmission. Others are left out and counted, as are held decodes followed
//!   by a line that could stand for a change of dial or of recording: a header, a decode of
//!   another mode, one off the slot grid or going back in time (a .wav replayed from disk is
//!   written with the recording's time of day and no header), or any line not of this layout.
//! - WSJT-X 2.0.1 to 3.3.0-beta13 (the same SourceForge repository to wsjtx-2.7.0;
//!   https://github.com/WSJTX/wsjtx tags v3.0.0 to v3.3.0-beta13): `MainWindow::write_all`,
//!   `yyMMdd_hhmmss`, the dial as `%10.3f `, `Rx` or `Tx`, the mode left-justified in 6, then
//!   the decoder's line without its time and mode mark: report, offset, audio Hz, a space, the
//!   message in 37 columns, a space and the annotation. Trimmed.
//! - JTDX 2.1.0-rc149 to 2.2.159 (https://github.com/jtdx-project/jtdx tags rc149 to 159):
//!   `yyyyMM_ALL.TXT`; a decode is `yyyyMMdd_` and the decoder's line,
//!   `format(i6.6,i4,f5.1,i5,1x,'~',1x,a26,a1)` (`':'` for FT4), trimmed, dated when written;
//!   dial lines `yyyyMMdd_hhmmss  14.074 MHz  FT8`; events `yyyyMMdd_hhmmss.zzz(offset)  ...`,
//!   without `(offset)` in rc149; transmissions `Transmitting 14.074 MHz  FT8:  msg`, with
//!   ` +1500Hz` or ` + 1500Hz` after `MHz` from 2.2.159.
//!
//! WSJT-X's annotation is `a` and the a-priori level when a decode used a-priori information,
//! and then a `?` replaces the message's last column when its quality was low. Both are taken
//! off the message and kept as flags.
//!
//! The live path (`files.rs`, `jtdx.rs`) reads one layout each, as it is written. This reader
//! is for whole files written over years: one file can hold several layouts (WSJT-X kept
//! appending to ALL.TXT through upgrades), so the layout is told from each line. Lines must be
//! given in the order they were written; a line that does not fit is counted, never guessed.
//! Shared with `files.rs`/`jtdx.rs` and worth merging later: the WSJT-X 2.x layout and the
//! JTDX decode and dial lines (read here in fixed columns, with dt and df).

use std::collections::{BTreeMap, BTreeSet, HashSet};

use osn_outcome::base_call;

use crate::band_of;
use crate::files::{decoder_marks, digits, is_decimal, is_message, mhz_to_hz, unix};

const DAY: u64 = 86_400;

/// Which writer's layout a line was in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// WSJT-X 1.8.0 to 2.0.0: the decoder's line with the time of day only; date and dial on
    /// header lines.
    WsjtxOld,
    /// WSJT-X 2.0.1 to 3.3.0-beta13: `write_all`, one line per decode with date and dial.
    Wsjtx,
    /// JTDX 2.1.0-rc149 to 2.2.159: `yyyyMM_ALL.TXT`, dial on lines of its own.
    Jtdx,
}

/// One FT8 or FT4 decode.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryDecode {
    /// The slot's start, seconds since 1970, as the program stamped it.
    pub slot_start: u64,
    pub dial_hz: u64,
    pub band: &'static str,
    /// `FT8` or `FT4`.
    pub mode: &'static str,
    pub snr: i32,
    /// Time offset, seconds, to the tenth the program printed.
    pub dt: f32,
    /// Audio frequency, Hz.
    pub df: u32,
    /// The message, without WSJT-X's a-priori annotation after it.
    pub message: String,
    /// WSJT-X marked it decoded with a-priori information (`a1` to `a7`).
    pub ap: bool,
    /// WSJT-X marked it low confidence, `?` in the message's last column. WSJT-X writes it
    /// only on an a-priori decode, but it is taken with or without the a-priori mark.
    pub lowq: bool,
    pub layout: Layout,
}

/// One of this station's transmissions. Read to learn the callsign; its text is sent only
/// where the client turns that on (decisions 202 and 212).
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryTx {
    /// As stamped, seconds since 1970: the slot start (WSJT-X before 2.2.0), or the second
    /// the line was written.
    pub t: u64,
    pub dial_hz: u64,
    pub band: &'static str,
    pub mode: &'static str,
    /// The audio offset, Hz, where the line gives one: WSJT-X 2.0.1 on, JTDX 2.2.159 on.
    pub df: Option<u32>,
    pub message: String,
    pub layout: Layout,
}

impl HistoryTx {
    /// The slot it was sent in, in half seconds since 1970, by the live rule
    /// ([`crate::session::tx_slot`]): a line stamped up to a second before a slot's edge (FT4's
    /// slot on the half second, or keyed early) is that slot's. Its UTC day is this slot's.
    pub fn slot_half(&self) -> u64 {
        crate::session::tx_slot(self.t, self.mode)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum HistoryLine {
    Decode(HistoryDecode),
    Tx(HistoryTx),
}

/// What became of the lines read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryCounts {
    pub lines: u64,
    pub decodes: u64,
    pub transmissions: u64,
    /// Header, dial and event lines: read for the date, dial or time, and not given.
    pub context: u64,
    /// Decodes and transmissions in modes other than FT8 and FT4.
    pub other_mode: u64,
    /// A dial outside the bands `band_of` knows.
    pub outside_bands: u64,
    /// Not shaped as any writer writes a line.
    pub unreadable: u64,
    /// Shaped right, but the date or dial they need has not been read.
    pub no_context: u64,
    /// Shaped right, but which day they belong to cannot be told.
    pub ambiguous_date: u64,
    /// Decodes stamped off their mode's slot grid: a recording decoded from disk, or damage.
    pub off_grid: u64,
    /// WSJT-X 1.8.0 to 2.0.0 decodes whose dial was not proven (module notes), left out.
    pub dial_unsure: u64,
}

/// What one line turned out to be.
enum Got {
    Line(HistoryLine),
    Context,
    OtherMode,
    OutsideBands,
    Unreadable,
    NoContext,
    Ambiguous,
    OffGrid,
    /// A WSJT-X 1.8.0 to 2.0.0 decode held until its dial is proven or not.
    Held,
    /// A WSJT-X 1.8.0 to 2.0.0 decode on a dial at or above 30 MHz, which cannot be proven;
    /// its slot's start.
    DialUnsure(u64),
}

/// WSJT-X 1.8.0 to 2.0.0 write a header for a dial change below this only.
const HEADER_BELOW_HZ: u64 = 30_000_000;

/// The date, dial and latest time a layout without them on every line has told so far.
#[derive(Debug, Default)]
struct Clock {
    /// Midnight of the last date read, seconds since 1970.
    date: Option<u64>,
    dial_hz: Option<u64>,
    /// The latest time read, from any line.
    last: Option<u64>,
}

/// Reads lines of ALL.TXT, any layout, in the order they were written.
#[derive(Debug, Default)]
pub struct HistoryReader {
    counts: HistoryCounts,
    old: Clock,
    jtdx: Clock,
    /// WSJT-X 1.8.0 to 2.0.0 decodes since the last line with a dial, all on its dial.
    held: Vec<HistoryDecode>,
    /// Held decodes proven by a transmission, to be given before it.
    ready: Vec<HistoryLine>,
    /// By UTC day, the decodes left out as `dial_unsure` (decision 212's `left`).
    left: BTreeMap<u64, u64>,
}

impl HistoryReader {
    pub fn new() -> Self {
        Self::default()
    }

    /// What became of the lines read so far; decodes still held at the end are left out.
    pub fn counts(&self) -> HistoryCounts {
        HistoryCounts { dial_unsure: self.counts.dial_unsure + self.held.len() as u64, ..self.counts.clone() }
    }

    /// The decodes of UTC day `day` (days since 1970) left out so far because their dial was
    /// not proven, those still held included: counted in `dial_unsure`, sent as the day's
    /// `left` (decision 212).
    pub fn left_on(&self, day: u64) -> u64 {
        self.left.get(&day).copied().unwrap_or(0) + self.held.iter().filter(|d| d.slot_start / DAY == day).count() as u64
    }

    /// Reads one line, with or without its line end, and gives the lines it settles, in the
    /// order written: that line, or none, after any held decodes it proves (module notes).
    pub fn read(&mut self, line: &[u8]) -> Vec<HistoryLine> {
        self.counts.lines += 1;
        let got = self.classify(line);
        let mut out = std::mem::take(&mut self.ready);
        let c = &mut self.counts;
        match got {
            Got::Line(l) => {
                match l {
                    HistoryLine::Decode(_) => c.decodes += 1,
                    HistoryLine::Tx(_) => c.transmissions += 1,
                }
                out.push(l);
            }
            Got::Context => c.context += 1,
            Got::OtherMode => c.other_mode += 1,
            Got::OutsideBands => c.outside_bands += 1,
            Got::Unreadable => c.unreadable += 1,
            Got::NoContext => c.no_context += 1,
            Got::Ambiguous => c.ambiguous_date += 1,
            Got::OffGrid => c.off_grid += 1,
            Got::Held => {}
            Got::DialUnsure(t) => {
                c.dial_unsure += 1;
                *self.left.entry(t / DAY).or_default() += 1;
            }
        }
        out
    }

    /// The held decodes meet a line that ends their run: a transmission (`tx`: its dial and
    /// stamp) on their dial and stamped after them proves it and they are given; anything else
    /// leaves them out, counted.
    fn settle(&mut self, tx: Option<(u64, u64)>) {
        let held = std::mem::take(&mut self.held);
        let proven = |(dial_hz, t): (u64, u64)| held.iter().all(|d| d.dial_hz == dial_hz && d.slot_start < t);
        if !held.is_empty() && tx.is_some_and(proven) {
            self.counts.decodes += held.len() as u64;
            self.ready.extend(held.into_iter().map(HistoryLine::Decode));
        } else {
            self.counts.dial_unsure += held.len() as u64;
            for d in &held {
                *self.left.entry(d.slot_start / DAY).or_default() += 1;
            }
        }
    }

    fn classify(&mut self, line: &[u8]) -> Got {
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(s) = std::str::from_utf8(line).ok().filter(|s| s.is_ascii()) else {
            self.settle(None);
            return Got::Unreadable;
        };
        let b = s.as_bytes();
        let lead = b.iter().take_while(|c| c.is_ascii_digit()).count();
        match (lead, b.get(lead)) {
            (6, Some(b'_')) if s.get(13..).is_some_and(|r| r.starts_with("  Transmitting ")) => return self.old_tx(s),
            (6, Some(b' ')) => {
                let got = self.old_decode(s);
                if !matches!(got, Got::Held) {
                    self.settle(None);
                }
                return got;
            }
            _ => {}
        }
        // Any other line may stand for a change of dial the held decodes did not see.
        self.settle(None);
        // JTDX's debug entries go on over lines that start with spaces, and it lists counters.
        if s.starts_with(' ') || s.starts_with("Counters: ") {
            return Got::Context;
        }
        match (lead, b.get(lead)) {
            (6, Some(b'_')) => wsjtx_line(s),
            (4, Some(b'-')) => self.old_header(s),
            // JT4, JT9 and JT65 decodes are timed to the minute: `hhmm`, then the mode's mark.
            (4, Some(b' ')) if b.get(19).is_some_and(|m| b"#@$:+&`".contains(m)) => Got::OtherMode,
            (8, Some(b'_')) => self.jtdx_line(s),
            _ => Got::Unreadable,
        }
    }

    /// `yyyy-MM-dd hh:mm  14.074 MHz  FT8`.
    fn old_header(&mut self, s: &str) -> Got {
        let b = s.as_bytes();
        if s.len() < 18 || b[4] != b'-' || b[7] != b'-' || b[10] != b' ' || b[13] != b':' || &s[16..18] != "  " {
            return Got::Unreadable;
        }
        let date = format!("{}{}{}", &s[0..4], &s[5..7], &s[8..10]);
        let time = format!("{}{}00", &s[11..13], &s[14..16]);
        let (Some(t), Some(dial_hz)) = (unix(&date, &time), dial_words(&s[18..])) else { return Got::Unreadable };
        self.old = Clock { date: Some(t - t % DAY), dial_hz: Some(dial_hz), last: Some(t) };
        Got::Context
    }

    /// `yyMMdd_hhmmss  Transmitting 14.074 MHz  FT8:  message`.
    fn old_tx(&mut self, s: &str) -> Got {
        let parsed = yymmdd_time(&s[..13]).zip(transmission(&s[13 + "  Transmitting ".len()..]));
        self.settle(parsed.as_ref().map(|(t, (dial_hz, ..))| (*dial_hz, *t)));
        let Some((t, (dial_hz, df, mode, message))) = parsed else { return Got::Unreadable };
        self.old = Clock { date: Some(t - t % DAY), dial_hz: Some(dial_hz), last: Some(t) };
        tx(t, dial_hz, &mode, df, message, Layout::WsjtxOld)
    }

    /// The decoder's line: `hhmmss`, report, offset, audio Hz, ` ~  `, the message.
    fn old_decode(&mut self, s: &str) -> Got {
        if s.len() < 24 {
            return Got::Unreadable;
        }
        let Some(tod) = time_of_day(&s[0..6]) else { return Got::Unreadable };
        let Some((snr, dt, df)) = numbers(&s[6..10], &s[10..15], &s[15..20]) else { return Got::Unreadable };
        if &s[20..24] != " ~  " {
            // MSK144 and the other modes timed to the second have their own marks.
            let b = s.as_bytes();
            return if b[20] == b' ' && b[22] == b' ' && b"&^#@$:+`".contains(&b[21]) { Got::OtherMode } else { Got::Unreadable };
        }
        // 22 columns (1.8, 1.9), else 37 (a DXpedition message in 1.9, and 2.0.0).
        let Some((message, ap, lowq)) = decoder_marks(&s[24..], 22).or_else(|| decoder_marks(&s[24..], 37)) else {
            return Got::Unreadable;
        };
        let (Some(date), Some(dial_hz), Some(last)) = (self.old.date, self.old.dial_hz, self.old.last) else { return Got::NoContext };
        // Written after the header that dates it, so not before it, nor before the last line;
        // a header written just after midnight can date a slot from just before it.
        let today = date + tod;
        let yesterday = (tod >= DAY - 120).then(|| today.checked_sub(DAY)).flatten();
        let Some(slot_start) = [yesterday, Some(today)].into_iter().flatten().find(|&t| t + 120 >= last) else {
            return Got::Ambiguous;
        };
        self.old.last = Some(slot_start);
        let mode = "FT8";
        match decode(HistoryDecode { slot_start, dial_hz, band: "", mode, snr, dt, df, message, ap, lowq, layout: Layout::WsjtxOld }) {
            Got::Line(HistoryLine::Decode(_)) if dial_hz >= HEADER_BELOW_HZ => Got::DialUnsure(slot_start),
            Got::Line(HistoryLine::Decode(d)) => {
                self.held.push(d);
                Got::Held
            }
            got => got,
        }
    }

    fn jtdx_line(&mut self, s: &str) -> Got {
        let (stamp, rest) = s.split_once(' ').unwrap_or((s, ""));
        if stamp.contains('.') {
            return self.jtdx_event(stamp, rest);
        }
        let Some((date, time)) = stamp.split_once('_') else { return Got::Unreadable };
        let Some(midnight) = unix(date, "000000") else { return Got::Unreadable };
        if time.len() == 4 && digits(time) {
            // JT9, JT65 and T10, timed to the minute.
            return Got::OtherMode;
        }
        let Some(tod) = time_of_day(time) else { return Got::Unreadable };
        if rest.split_whitespace().nth(1) == Some("MHz") {
            // A dial line: the dial, `MHz`, the mode, and from rc150 on a change `JTDX v...`.
            let Some(dial_hz) = dial_words(rest) else { return Got::Unreadable };
            self.jtdx = Clock { date: Some(midnight), dial_hz: Some(dial_hz), last: Some(midnight + tod) };
            return Got::Context;
        }
        // A decode, in the decoder's fixed columns after `yyyyMMdd_`.
        if s.len() < 33 || s.len() > 59 {
            return Got::Unreadable;
        }
        let Some((snr, dt, df)) = numbers(&s[15..19], &s[19..24], &s[24..29]) else { return Got::Unreadable };
        let b = s.as_bytes();
        if b[29] != b' ' || b[31] != b' ' {
            return Got::Unreadable;
        }
        let mode = match b[30] {
            b'~' => "FT8",
            b':' => "FT4",
            b'#' | b'@' | b'+' => return Got::OtherMode,
            _ => return Got::Unreadable,
        };
        // 26 columns of message, then one JTDX uses to mark how it decoded.
        let message = s[32..s.len().min(58)].trim_end();
        if !is_message(message) {
            return Got::Unreadable;
        }
        let Some(dial_hz) = self.jtdx.dial_hz else { return Got::NoContext };
        // Dated when written, timed by its slot: a slot from the last minute of a day may be
        // written on the next. Placed by the lines around it, or not at all.
        let written_day = midnight + tod;
        let slot_start = if tod < DAY - 60 {
            written_day
        } else {
            let Some(last) = self.jtdx.last else { return Got::Ambiguous };
            let near = [Some(written_day), written_day.checked_sub(DAY)].into_iter().flatten().filter(|t| t.abs_diff(last) <= 300);
            match near.min_by_key(|t| t.abs_diff(last)) {
                Some(t) => t,
                None => return Got::Ambiguous,
            }
        };
        self.jtdx.last = Some(slot_start);
        let message = message.to_string();
        decode(HistoryDecode { slot_start, dial_hz, band: "", mode, snr, dt, df, message, ap: false, lowq: false, layout: Layout::Jtdx })
    }

    /// `yyyyMMdd_hhmmss.zzz(offset)` (no offset in rc149), then what happened.
    fn jtdx_event(&mut self, stamp: &str, rest: &str) -> Got {
        let (time, offset) = match stamp.split_once('(') {
            Some((time, offset)) => (time, Some(offset)),
            None => (stamp, None),
        };
        if let Some(offset) = offset {
            let offset = offset.strip_suffix(')').unwrap_or("");
            if offset.is_empty() || !offset.bytes().all(|b| b.is_ascii_digit() || b".-+eE".contains(&b)) {
                return Got::Unreadable;
            }
        }
        let t = (|| {
            let (date, clock) = time.split_once('_')?;
            let (hms, ms) = clock.split_once('.')?;
            (ms.len() == 3 && digits(ms)).then_some(())?;
            unix(date, hms)
        })();
        let Some(t) = t else { return Got::Unreadable };
        let rest = rest.trim_start();
        // In debug mode the program and its version come first.
        let rest = if rest.starts_with("JTDX v") { rest.find(" Transmitting ").map_or(rest, |i| &rest[i + 1..]) } else { rest };
        let Some(text) = rest.strip_prefix("Transmitting ").or_else(|| rest.strip_prefix("Retransmitting ")) else {
            self.jtdx.last = Some(t);
            return Got::Context;
        };
        let Some((dial_hz, df, mode, message)) = transmission(text) else { return Got::Unreadable };
        self.jtdx = Clock { date: Some(t - t % DAY), dial_hz: Some(dial_hz), last: Some(t) };
        tx(t, dial_hz, &mode, df, message, Layout::Jtdx)
    }
}

/// WSJT-X 2.0.1 and later: one line per decode or transmission, in fixed columns.
fn wsjtx_line(s: &str) -> Got {
    let b = s.as_bytes();
    if s.len() < 33 || b[23] != b' ' || b[26] != b' ' {
        return Got::Unreadable;
    }
    let (Some(t), Some(dial_hz)) = (yymmdd_time(&s[..13]), mhz_to_hz(s[13..23].trim_start())) else { return Got::Unreadable };
    let direction = &s[24..26];
    match direction {
        "Rx" | "Tx" => {}
        // 2.7's lines about checks and verified SuperFox calls.
        "Ck" | "Vf" => return Got::Context,
        _ => return Got::Unreadable,
    }
    let mode = match &s[27..33] {
        "FT8   " => "FT8",
        "FT4   " => "FT4",
        _ => return Got::OtherMode,
    };
    if s.len() < 48 || b[47] != b' ' {
        return Got::Unreadable;
    }
    let Some((snr, dt, df)) = numbers(&s[33..37], &s[37..42], &s[42..47]) else { return Got::Unreadable };
    if direction == "Tx" {
        let message = s[48..].to_string();
        return if is_message(&message) { tx(t, dial_hz, mode, Some(df), message, Layout::Wsjtx) } else { Got::Unreadable };
    }
    let Some((message, ap, lowq)) = decoder_marks(&s[48..], 37) else { return Got::Unreadable };
    decode(HistoryDecode { slot_start: t, dial_hz, band: "", mode, snr, dt, df, message, ap, lowq, layout: Layout::Wsjtx })
}

/// Fills in the band, or counts a dial outside the bands or a stamp off the slot grid.
fn decode(mut d: HistoryDecode) -> Got {
    if d.slot_half().is_none() {
        return Got::OffGrid;
    }
    match band_of(d.dial_hz) {
        Some(band) => {
            d.band = band;
            Got::Line(HistoryLine::Decode(d))
        }
        None => Got::OutsideBands,
    }
}

fn tx(t: u64, dial_hz: u64, mode: &str, df: Option<u32>, message: String, layout: Layout) -> Got {
    let mode = match mode {
        "FT8" => "FT8",
        "FT4" => "FT4",
        _ => return Got::OtherMode,
    };
    match band_of(dial_hz) {
        Some(band) => Got::Line(HistoryLine::Tx(HistoryTx { t, dial_hz, band, mode, df, message, layout })),
        None => Got::OutsideBands,
    }
}

/// Report (`i4`), time offset (`f5.1`) and audio frequency (`i5`), each right-justified.
fn numbers(snr: &str, dt: &str, df: &str) -> Option<(i32, f32, u32)> {
    let (snr, dt, df) = (snr.trim_start(), dt.trim_start(), df.trim_start());
    let snr: i32 = digits(snr.strip_prefix('-').unwrap_or(snr)).then(|| snr.parse().ok())??;
    let dt: f32 = is_decimal(dt.strip_prefix('-').unwrap_or(dt)).then(|| dt.parse().ok())??;
    let df: u32 = digits(df).then(|| df.parse().ok())??;
    Some((snr, dt, df))
}

/// `14.074 MHz  FT8:  message`, after `Transmitting `; JTDX 2.2.159 puts ` +1500Hz` or
/// ` + 1500Hz` after `MHz`.
fn transmission(text: &str) -> Option<(u64, Option<u32>, String, String)> {
    let mut rest = text;
    let mut word = || {
        let s = rest.trim_start();
        let end = s.find(' ').unwrap_or(s.len());
        rest = &s[end..];
        Some(&s[..end]).filter(|w| !w.is_empty())
    };
    let dial_hz = qt_mhz(word()?)?;
    (word()? == "MHz").then_some(())?;
    let mut next = word()?;
    let mut df = None;
    if let Some(offset) = next.strip_prefix('+') {
        let offset = if offset.is_empty() { word()? } else { offset };
        df = Some(offset.strip_suffix("Hz").filter(|o| digits(o))?.parse().ok()?);
        next = word()?;
    }
    let mode = next.strip_suffix(':').filter(|m| !m.is_empty())?.to_string();
    let message = rest.trim().to_string();
    is_message(&message).then_some((dial_hz, df, mode, message))
}

/// `14.074 MHz  FT8`, and anything after: the dial.
fn dial_words(text: &str) -> Option<u64> {
    let mut words = text.split_whitespace();
    let dial_hz = qt_mhz(words.next()?)?;
    (words.next()? == "MHz" && words.next().is_some()).then_some(dial_hz)
}

/// MHz as Qt prints a number to 12 digits: `14.074`, `7.0475`, or `28` for a whole one.
fn qt_mhz(s: &str) -> Option<u64> {
    if s.contains('.') {
        mhz_to_hz(s)
    } else {
        (digits(s) && s.len() <= 6).then(|| s.parse::<u64>().ok().map(|m| m * 1_000_000)).flatten()
    }
}

/// `yyMMdd_hhmmss`, UTC.
fn yymmdd_time(s: &str) -> Option<u64> {
    let (date, time) = s.split_once('_')?;
    (date.len() == 6).then_some(())?;
    unix(&format!("20{date}"), time)
}

/// `hhmmss`, in seconds since midnight.
fn time_of_day(s: &str) -> Option<u64> {
    unix("19700101", s)
}

impl HistoryDecode {
    /// The slot's true start in half seconds since 1970, as the heard record keeps it: an FT4
    /// slot stamped :07 starts at :07.5. `None` when the stamp is off the mode's grid.
    pub fn slot_half(&self) -> Option<u64> {
        let period = if self.mode == "FT4" { 15 } else { 30 };
        [2 * self.slot_start, 2 * self.slot_start + 1].into_iter().find(|h| h % period == 0)
    }

    /// The same decode has the same key whichever program or file it came from: the slot's
    /// true start in seconds (`.5` for half of one), band, mode and message. The report,
    /// offset and audio frequency differ between programs.
    pub fn key(&self) -> String {
        let h = self.slot_half().unwrap_or(2 * self.slot_start);
        let half = if h % 2 == 1 { ".5" } else { "" };
        format!("{}{half}|{}|{}|{}", h / 2, self.band, self.mode, self.message)
    }
}

/// Whose station a day's transmissions show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DayStation {
    /// One callsign, without prefix or suffix, and its four-character locator when the day's
    /// messages give exactly one.
    Call { call: String, grid: Option<String> },
    /// More than one callsign, each without prefix or suffix.
    Mixed(Vec<String>),
    /// Transmissions, none of which shows a callsign.
    Unknown,
    NoTransmissions,
}

/// One UTC day of history.
#[derive(Debug, Clone, PartialEq)]
pub struct HistoryDay {
    /// Days since 1970.
    pub day: u64,
    /// `yyyy-MM-dd`.
    pub date: String,
    pub decodes: Vec<HistoryDecode>,
    pub tx: Vec<HistoryTx>,
    pub station: DayStation,
    /// Decodes of the day left out because their band was not certain, as the reader counted
    /// them ([`HistoryReader::left_on`]); 0 until the caller sets it. Sent as `left`.
    pub left: u64,
    /// Skip unless the operator ticks it: the day's transmissions show a callsign other than
    /// the operator's, more than one, or none that can be read.
    pub other_call: bool,
}

#[derive(Debug, Default)]
struct DayLines {
    decodes: Vec<HistoryDecode>,
    tx: Vec<HistoryTx>,
    seen: HashSet<String>,
}

/// Groups lines by UTC day, dropping a decode or transmission seen before.
#[derive(Debug, Default)]
pub struct HistoryDays {
    days: BTreeMap<u64, DayLines>,
    duplicates: u64,
}

impl HistoryDays {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add(&mut self, line: HistoryLine) {
        let (t, key) = match &line {
            HistoryLine::Decode(d) => (d.slot_start, d.key()),
            HistoryLine::Tx(x) => (x.slot_half() / 2, format!("tx|{}|{}|{}|{}", x.t, x.band, x.mode, x.message)),
        };
        let day = self.days.entry(t / DAY).or_default();
        if !day.seen.insert(key) {
            self.duplicates += 1;
            return;
        }
        match line {
            HistoryLine::Decode(d) => day.decodes.push(d),
            HistoryLine::Tx(x) => day.tx.push(x),
        }
    }

    /// Decodes and transmissions dropped as seen before.
    pub fn duplicates(&self) -> u64 {
        self.duplicates
    }

    /// The days in order, each flagged against the operator's callsign today.
    pub fn finish(self, my_call: &str) -> Vec<HistoryDay> {
        self.days
            .into_iter()
            .map(|(day, lines)| {
                let station = station(&lines.tx, my_call);
                let other_call = match &station {
                    DayStation::Call { call, .. } => base_call(call) != base_call(my_call),
                    DayStation::Mixed(_) | DayStation::Unknown => true,
                    DayStation::NoTransmissions => false,
                };
                HistoryDay { day, date: civil_date(day), decodes: lines.decodes, tx: lines.tx, station, other_call, left: 0 }
            })
            .collect()
    }
}

fn station(tx: &[HistoryTx], my_call: &str) -> DayStation {
    if tx.is_empty() {
        return DayStation::NoTransmissions;
    }
    // A locator-shaped sender beside a plain word 1 is read by the day's context: a callsign
    // the day shows by its place, or today's.
    let shown: BTreeSet<String> = tx.iter().filter_map(|x| sender(&x.message)).map(|c| base_call(&c)).collect();
    let mine = base_call(my_call);
    let known = |c: &str| shown.contains(c) || c == mine;
    // By base callsign: Q0ABC and Q0ABC/P on one day are one station.
    let calls: BTreeSet<String> = tx.iter().filter_map(|x| sender_known(&x.message, &known)).map(|c| base_call(&c)).collect();
    let grids: BTreeSet<String> = tx.iter().filter_map(|x| own_grid_known(&x.message, &known)).collect();
    let mut calls = calls.into_iter();
    match (calls.next(), calls.len()) {
        (None, _) => DayStation::Unknown,
        (Some(call), 0) => DayStation::Call { call, grid: (grids.len() == 1).then(|| grids.into_iter().next()).flatten() },
        (Some(first), _) => DayStation::Mixed(std::iter::once(first).chain(calls).collect()),
    }
}

/// Who sent a message, read only from a standard FT8 or FT4 form by the shared parser
/// ([`crate::parse_text`]): `CQ [modifier] call [locator]`, or `to from` followed by nothing,
/// a locator, `R locator`, a report, an `R` report, `RRR`, `RR73` or `73`. In a DXpedition
/// message, the part after the last `;`. Free text such as `TNX Q0ZZZ 73` names no sender.
///
/// A callsign can be shaped as a 6-character locator (decision 210: RP80AB, GB22GD), so a word
/// is taken for one by its place, never by shape alone: after CQ with a grid, hashed
/// (`<RP80AB>`: free text cannot hold a `<`), as word 1, or as word 2 beside a hashed word 1.
/// A locator-shaped word 2 beside a plain word 1, or after CQ with no grid, may be free text
/// ("Q2DX JO22OI" tells a station my locator, "CQ JO22OI"): it names no sender here;
/// [`sender_known`] reads it by the day's context.
pub fn sender(message: &str) -> Option<String> {
    sender_known(message, &|_| false)
}

/// [`sender`], also taking a locator-shaped word 2 beside a plain word 1, or after CQ with no
/// grid, as the sender when
/// `known` says its base call is one the day shows by its place, or today's.
pub fn sender_known(message: &str, known: &dyn Fn(&str) -> bool) -> Option<String> {
    let part = message.rsplit(';').next()?;
    let words: Vec<&str> = part.split_whitespace().collect();
    let from = match crate::parse_text(part) {
        crate::Text::Cq { from } => {
            let at = words.iter().position(|w| w.trim_matches(|c| c == '<' || c == '>').eq_ignore_ascii_case(&from))?;
            let modifier = at == 1 || (at == 2 && !is_call(words[1]));
            let rest = match &words[at + 1..] {
                [] => true,
                [g] => is_grid(g),
                _ => false,
            };
            // A locator-shaped word after CQ with no grid may be free text ("CQ JO22OI").
            let placed = at + 1 < words.len() || hashed(words[at]) || !crate::heard::locator(words[at]) || known(&base_call(&from));
            (modifier && rest && placed).then_some(from)?
        }
        crate::Text::Directed { from, .. } => {
            let rest = match &words[2..] {
                [] => true,
                ["R", g] => is_grid(g),
                [w] => is_grid(w) || is_report(w) || w.strip_prefix('R').is_some_and(is_report) || matches!(*w, "RRR" | "RR73" | "73"),
                _ => false,
            };
            let placed = hashed(words[0]) || hashed(words[1]) || !crate::heard::locator(words[1]) || known(&base_call(&from));
            (is_call(words[0]) && is_call(words[1]) && rest && placed).then_some(from)?
        }
        crate::Text::Unknown => return None,
    };
    is_call(&from).then_some(from)
}

fn hashed(w: &str) -> bool {
    w.starts_with('<') && w.ends_with('>')
}

/// The base calls of the sender and the station `message` sends an exchange to: two
/// callsigns, then a report, an `R` report, `RRR`, `RR73` or `73`. Free text (13 characters at
/// most) cannot hold that, so the station was worked as a callsign.
pub(crate) fn exchanged(message: &str) -> Option<(String, String)> {
    let words: Vec<&str> = message.rsplit(';').next()?.split_whitespace().collect();
    let [to, from, w] = words[..] else { return None };
    let exchange = is_report(w) || w.strip_prefix('R').is_some_and(is_report) || matches!(w, "RRR" | "RR73" | "73");
    (exchange && is_call(to) && is_call(from)).then(|| (base_call(from), base_call(to)))
}

/// `-05` or `+12`.
fn is_report(w: &str) -> bool {
    let b = w.as_bytes();
    b.len() == 3 && (b[0] == b'-' || b[0] == b'+') && b[1].is_ascii_digit() && b[2].is_ascii_digit()
}

/// A locator as the last word of a standard message that names its sender.
pub(crate) fn own_grid(message: &str) -> Option<String> {
    own_grid_known(message, &|_| false)
}

/// [`own_grid`], its sender read as [`sender_known`] reads it.
fn own_grid_known(message: &str, known: &dyn Fn(&str) -> bool) -> Option<String> {
    sender_known(message, known)?;
    let last = message.rsplit(';').next()?.split_whitespace().last()?;
    (is_grid(last) && last != "RR73").then(|| last.to_string())
}

/// Shaped as a callsign, plain or hashed, as the server takes one (decision 121). A
/// 6-character locator can be one (decision 210); its place in the message decides.
fn is_call(w: &str) -> bool {
    let w = w.strip_prefix('<').and_then(|c| c.strip_suffix('>')).unwrap_or(w);
    osn_outcome::is_amateur_call(&w.to_ascii_uppercase()) && !is_grid(w)
}

fn is_grid(w: &str) -> bool {
    let b = w.as_bytes();
    b.len() == 4 && (b'A'..=b'R').contains(&b[0]) && (b'A'..=b'R').contains(&b[1]) && b[2].is_ascii_digit() && b[3].is_ascii_digit()
}

/// Days since 1970 as `yyyy-MM-dd` (Howard Hinnant's civil_from_days).
pub fn civil_date(day: u64) -> String {
    let z = day as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}
