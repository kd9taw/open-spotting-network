//! Every word the window shows about the `heard` record ("what my radio decodes"), in one
//! place. The window's HTML holds none of them: it is given them in `View::heard`.
//!
//! DRAFT, but for what is marked approved below: the owner approves it before any release
//! (decision 167); `tests/heard_words.rs` pins each string so that a change is deliberate.

use serde::Serialize;

/// The label beside the box on the first screen, ticked for a new install (decision 167).
pub const FIRST_RUN_BOX: &str = "Also send what my radio decodes.";

/// Under that box on the first screen. DRAFT (decisions 202 and 212, 2026-12-16): "It also
/// says in which periods you were transmitting, with what you sent and the transmit power you
/// entered while ... is on, ..." was "..., but not what you sent, ...".
pub const FIRST_RUN_TEXT: &str = "About once a minute this program sends the server every FT8 and FT4 message your radio decoded: the time, band and frequency, the message as decoded, its signal report, timing and audio offset, with your callsign and four-character locator and this program's name and version. It also says in which periods you were transmitting, with what you sent and the transmit power you entered while \"Send contact outcomes\" is on, and in which your radio heard nothing. These are kept with no time limit as part of an open record of propagation, and may be published with your callsign as the receiver, much as PSK Reporter shows who heard whom. WSJT-X or JTDX keeps reporting to PSK Reporter as before. Untick the box to not send them.";

/// The switch, on "Stations" and under "What is sent".
pub const SWITCH: &str = "Send what my radio decodes";

/// The notice at the top of "Stations" while sending is on: its bold sentence, then the rest.
pub const NOTICE_HEAD: &str = "This program is sending what your radio decodes.";
pub const NOTICE_TEXT: &str = "About once a minute it sends the server every FT8 and FT4 message your radio decoded, with your callsign and four-character locator. These may be published with your callsign as the receiver. The full list is under \"What is sent\" in the side bar.";

/// Under the switch in "What is sent". DRAFT (decisions 202, 210 and 212, 2026-12-16): "It
/// also says in which periods you were transmitting and in which periods ..." lost ", but not
/// what you sent,", and the sentence after it, from "While \"Send contact outcomes\" is on", is
/// new. Approved (decisions 275 and 286): what is kept while it is off.
pub const WHAT_IS_SENT: &str = "On unless you turn it off. While it is off, nothing new is kept or sent. A note of the times and bands sent before, and the copies of days sent from a folder, stay on this computer; the copies are deleted when this program runs 30 days after the day was sent or later. While it is on, about once a minute this program sends the server every FT8 and FT4 message your radio decoded since the last time: the time, band and dial frequency, the message exactly as decoded, its signal report, time offset and audio offset, and whether the decoding program marked it as decoded with a-priori help or as low confidence. With them go your callsign (without prefix or suffix), your four-character locator, the decoding program's name (WSJT-X or JTDX) and this program's name and version. It also says in which periods you were transmitting and in which periods your radio was decoding and heard nothing; some of those empty periods are inferred from the log files rather than seen. While \"Send contact outcomes\" is on, a period you were transmitting in also carries what you sent: the message, with any locator of six characters or more in it cut to four characters, its audio offset, and the transmit power you entered under \"Station details\". Other modes, audio and your logbook are never sent. These are kept with no time limit as part of an open record of propagation, and may be published with your callsign as the receiver, much as PSK Reporter shows who heard whom. WSJT-X or JTDX keeps reporting to PSK Reporter as before. If the server cannot be reached they wait on this computer and are sent later, for up to seven days, or less while very many are waiting; older ones are dropped.";

/// Under the "Send contact outcomes" consent text, in "What is sent". DRAFT (decisions 202, 210
/// and 212, 2026-12-16): new, so that switch's own text says what it adds to the decode record.
pub const OUTCOMES_TX: &str = "While this and \"Send what my radio decodes\" are both on, what your radio decodes also carries what you sent in each period you were transmitting: the message, with any locator of six characters or more in it cut to four characters, its audio offset, and the transmit power you entered under \"Station details\". It may be published with your callsign as the receiver.";

/// Under the "Station details" text on what is sent. DRAFT (decision 202, 2026-12-16): new, as
/// the power now also goes with the decode record.
pub const DETAILS_POWER: &str = "While \"Send contact outcomes\" and \"Send what my radio decodes\" are both on, the transmit power also goes with each period you were transmitting in what your radio decodes, which may be published with your callsign as the receiver.";

/// Once, for an install that passed the first screen before this version and that the
/// update turned on (decision 167: "just turn it on, only initial testers are on").
pub const NEW_NOTICE: &str = "New in this version: this program also sends what your radio decodes, every FT8 and FT4 message, with your callsign. \"What is sent\" in the side bar says what that is, and has the switch to turn it off.";

/// The panel under "What is sent": its heading, then one line per count.
pub const PANEL_HEADING: &str = "What your radio decoded, since this program was opened";
pub const PANEL_SLOTS: &str = "Periods sent";
pub const PANEL_DECODES: &str = "Messages sent";
pub const PANEL_WAITING: &str = "Periods waiting to be sent";
pub const PANEL_MISSING: &str = "Periods left out: their messages could not be found";
pub const PANEL_UNREADABLE: &str = "Messages that could not be read";
pub const PANEL_OUT_OF_WINDOW: &str = "Periods left out as too old or too far ahead";
pub const PANEL_REFUSED: &str = "Batches the server refused";
pub const PANEL_DROPPED: &str = "Batches dropped unsent: too old, too many, or damaged";

/// What became of the last attempt to send, when it did not go well.
pub fn note_off(minutes: u64) -> String {
    format!("The server is not collecting decodes now. They are kept and will be tried again in {minutes} minutes.")
}

pub fn note_failed(why: &str, minutes: u64) -> String {
    format!("Decodes not sent: {why}. They are kept and will be tried again in {minutes} minutes.")
}

/// Approved (decisions 273, 275 and 286): why batches wait when the times they are from cannot be
/// noted; the middle of [`note_failed`].
pub fn hour_not_noted(why: &str) -> String {
    format!("the times they are from could not be noted on this computer ({why})")
}

pub fn note_refused(batches: usize, status: u16) -> String {
    format!("The server refused {batches} batch(es) of decodes as invalid ({status}). They were removed.")
}

pub fn note_unwritten(why: &str) -> String {
    format!("Decodes could not be kept for sending: {why}")
}

/// The static words, as the window is given them.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Words {
    pub first_run_box: &'static str,
    pub first_run_text: &'static str,
    pub switch: &'static str,
    pub notice_head: &'static str,
    pub notice_text: &'static str,
    pub what_is_sent: &'static str,
    pub new_notice: &'static str,
    pub panel_heading: &'static str,
    pub outcomes_tx: &'static str,
    pub details_power: &'static str,
}

pub const WORDS: Words = Words {
    first_run_box: FIRST_RUN_BOX,
    first_run_text: FIRST_RUN_TEXT,
    switch: SWITCH,
    notice_head: NOTICE_HEAD,
    notice_text: NOTICE_TEXT,
    what_is_sent: WHAT_IS_SENT,
    new_notice: NEW_NOTICE,
    panel_heading: PANEL_HEADING,
    outcomes_tx: OUTCOMES_TX,
    details_power: DETAILS_POWER,
};
