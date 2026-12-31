//! Every word the window shows about the history upload ("Send my decode history"), in one
//! place. The window's HTML holds none of them: it is given them in `View::history`.
//!
//! Approved by the owner (decisions 165 and 167; the install-key notes and the other-server note
//! on 2026-12-14), but for what decision 212 added, marked DRAFT below: the owner approves it
//! before any release. The words of decisions 270 and 273 were approved with decision 275. `tests/history_words.rs` pins each string so that a change is deliberate.

use serde::Serialize;

/// The heading over the button, under "What is sent".
pub const TITLE: &str = "Send my decode history.";

/// Under the heading: the design's wording (section 4), adapted to the main switch.
///
/// DRAFT (decision 212, 2026-12-16): the five sentences from "While \"Send contact outcomes\"
/// is on" to "their text is not sent." replace "Your own transmissions are read to learn your
/// callsign and locator on each day; their text is not sent." They are the past-calls design's
/// (section 5), but for "exactly as sent" taken out and its locator sentence replaced, as
/// decision 210 cuts a locator of 6 characters or more to 4 (an 8-character one too, since the
/// review of 8cabdca).
///
/// Approved: the folder in the first two sentences (decision 275), and the one on days that show
/// no locator (decision 284).
pub const TEXT: &str = "This reads the ALL.TXT files WSJT-X or JTDX has kept on this computer, and those in a folder you choose, and sends the server every FT8 and FT4 message in them, as \"Send what my radio decodes\" does, marked as history. It stops where sending what your radio decodes began, except for files in a folder you choose: from those it sends the days you name, but not what this program already sent as it was heard. While \"Send contact outcomes\" is on, your own transmissions are sent too: the text of each and its audio offset. From them the server works out which stations you called in the past and whether a contact followed, and keeps that with your callsign. These past calls carry no score and are never part of the score's public test. Any locator of six characters or more in a message is cut to its first four characters before it is sent. While \"Send contact outcomes\" is off, your transmissions are read only to learn your callsign and locator on each day, and their text is not sent. A day whose transmissions show no locator takes the one from your nearest transmission under the same callsign on another day. If there is none, or the day has no transmission at all, the day is sent only once you have confirmed or typed its locator, and marked so; a day with no transmission goes under the callsign set now. Days under another callsign are listed here and sent only if you tick them. The files themselves never leave this computer. It runs only when you press the button, and only while \"Take part in OSN\" and \"Send what my radio decodes\" are on; turning either off pauses it. It can be paused, and never runs by itself.";

pub const BUTTON: &str = "Send history";
pub const PAUSE: &str = "Pause";

/// Beside the button while it cannot be used.
pub const UNAVAILABLE: &str = "To send your decode history, turn on \"Take part in OSN\" and \"Send what my radio decodes\".";

/// Over the list of days under other callsigns.
pub const GROUPS_HEADING: &str = "Days under another callsign, sent only if ticked:";

/// Approved (decisions 270 and 275): over the days whose own transmissions show no locator, and under it.
pub const LOCATE_HEADING: &str = "Days that do not show where you were:";
pub const LOCATE_TEXT: &str = "On these days your transmissions show no locator. Nothing of them is sent until you give it. Each box starts with the locator set in WSJT-X or JTDX now: correct it if you were somewhere else, change the dates if you moved, and press \"Use this locator\". Then press \"Send history\" again. Once a day has been sent, its locator cannot be changed here.";
pub const LOCATE_FROM: &str = "From";
pub const LOCATE_TO: &str = "to";
pub const LOCATE_GRID: &str = "Locator";
pub const LOCATE_BUTTON: &str = "Use this locator";

/// Approved (decisions 270 and 275): the folder the operator can choose.
pub const FOLDER_SUMMARY: &str = "Files from a trip or another computer";
pub const FOLDER_TEXT: &str = "Copy the ALL.TXT files, names unchanged, into one folder on this computer, or folders directly inside it. Give its path and the first and last day of the trip (UTC). Lines already sent are left out. This program keeps a copy of each day sent, with your own transmissions if those were sent, on this computer, and deletes it when it runs 30 days after that or later.";
pub const FOLDER_NOT_USED: &str = "Nothing was sent: what is in these boxes is not in use yet. Press \"Use this folder\", then \"Send history\" again.";
pub const FOLDER_FIRST: &str = "First day";
pub const FOLDER_LAST: &str = "Last day";
pub const FOLDER_BUTTON: &str = "Use this folder";

/// DRAFT (decision 212, answer 5): above the button, for an install that pressed "Send history"
/// under 0.4.0, while "Send contact outcomes" is on, until "Send history" is pressed again.
pub const NOTICE: &str = "New in this version: \"Send history\" also sends the text of your own past transmissions, so the server can work out which stations you called. Days already sent are sent again and take the place of the earlier copy. Nothing is sent until you press \"Send history\".";

pub const READING: &str = "Reading the files on this computer.";
pub const NOTE_SWITCHED_OFF: &str = "Paused: \"Take part in OSN\" or \"Send what my radio decodes\" was turned off. Press \"Send history\" to go on.";
pub const NOTE_PAUSED: &str = "Paused. Press \"Send history\" to go on.";
pub const NOTE_NO_STATION: &str = "Your callsign and locator are not known yet. Start WSJT-X or JTDX with My Call and My Grid set, then press \"Send history\" again.";
pub const NOTE_NO_FILES: &str = "No ALL.TXT files were found on this computer.";
/// The install's key file is there but cannot be read as a key: it is never overwritten.
pub const NOTE_KEY_UNREADABLE: &str = "History cannot be sent: this install's key file (install-key, beside the settings) could not be read. It has been left as it is, and nothing was sent.";
/// No key file, and a new key could not be saved: none is used.
pub const NOTE_KEY_UNSAVED: &str = "History cannot be sent: this install's key could not be saved beside the settings, so nothing was sent. Check that the folder can be written to, then open the program again.";
/// No key file, and the system's random source gave no bytes for a new key: none is made.
pub const NOTE_KEY_UNMADE: &str = "History cannot be sent: this computer gave no random number for this install's key, so nothing was sent. Open the program again to try once more.";
/// The Server in Settings is not OSN's own over HTTPS: the install key goes nowhere else
/// (decision 175).
pub const NOTE_SERVER_NOT_OSN: &str = "History cannot be sent: it goes only to https://api.openspotting.org, and the Server in Settings is set to another address, so nothing was sent.";

/// A run that stopped on the server's answer or for want of one.
pub fn note_stopped(why: &str) -> String {
    format!("Paused: {why}. Press \"Send history\" to go on.")
}

pub fn note_unreadable_file(why: &str) -> String {
    format!("The files could not be read: {why}")
}

/// Approved (decisions 270 and 275): what was typed is not a locator.
pub fn not_a_locator(typed: &str) -> String {
    format!("\"{typed}\" is not a locator. Type two letters from A to R and two digits, such as FN31.")
}

/// Approved (decisions 270 and 275): no listed day is between the two dates.
pub const NO_SUCH_DAYS: &str = "None of the days listed is between those dates.";

/// Approved (decisions 270 and 275): the folder typed is not there, or holds no file to read.
pub fn no_folder(path: &str) -> String {
    format!("There is no folder at {path}.")
}
pub fn no_files_in(path: &str) -> String {
    format!("No ALL.TXT file of WSJT-X or JTDX was found in {path}, or in the folders directly inside it. The files must have the names the programs give them, such as ALL.TXT, 2026-11-ALL.TXT or 202611_ALL.TXT.")
}

/// Approved (decisions 273 and 275): the trip's dates.
pub const NEED_DATES: &str = "Give the first and the last day of the trip, as UTC dates. Without both, nothing in the folder is read.";
pub const DATES_REVERSED: &str = "The first day of the trip is after the last. Put them in order.";

pub const TRIP_TOO_LONG: &str = "A trip can be at most 366 days long. Send a longer one in parts.";

/// Approved (decisions 270, 273 and 275): the folder chosen.
pub fn folder_now(path: &str, first: &str, last: &str) -> String {
    format!("Also read when you press \"Send history\", until this program is closed: {path}, from {first} to {last}")
}

/// Approved (decisions 273 and 275): the note of the hours sent live was lost.
pub const NOTE_HOURS_LOST: &str = "This program's note of the hours it sent as they were heard was lost or cannot be read. For the time before that, a line in the folder is left out wherever it may have been sent already.";

/// Approved (decisions 273 and 275): why a run stopped before a day with the trip's lines, the middle of
/// [`note_stopped`].
pub fn day_not_kept(why: &str) -> String {
    format!("a copy of the day could not be kept on this computer ({why})")
}

/// Approved (decisions 273 and 275): days of a trip the server already holds in part, and which cannot be
/// added to without the risk of losing some of that.
pub fn note_left_as_held(days: u64) -> String {
    format!("{days} day(s) of the trip were not sent. The server already holds a part of them that this program can no longer check, or must not send again while \"Send contact outcomes\" is off. What it holds is left as it is.")
}

/// Approved (decisions 273 and 275): whole days in the usual files that were never sent.
pub fn note_not_sent_live(days: u64) -> String {
    format!("The files on this computer hold {days} day(s) that were not sent, because this program was closed or not sending then. To send them, give the folder they are in and the first and last day under \"{FOLDER_SUMMARY}\".")
}

/// What a run has done so far.
pub struct Counts<'a> {
    pub files: u64,
    pub megabytes: u64,
    pub from: &'a str,
    pub sent: u64,
    pub held: u64,
    pub skipped: u64,
    /// Days not sent because the operator has not given their locator.
    pub waiting: u64,
    pub settings: u64,
    pub refused: u64,
    pub unreadable: u64,
    /// Lines of the chosen folder left out as sent live, or perhaps; none without a folder.
    pub left_out: Option<u64>,
}

/// What a run has done, in one line.
pub fn progress(c: &Counts) -> String {
    let Counts { files, megabytes, from, sent, held, skipped, waiting, settings, refused, unreadable, left_out } = c;
    let line = format!(
        "Found {files} file(s), {megabytes} MB, from {from}. Days sent: {sent}; already there: {held}; under another callsign, not ticked: {skipped}; waiting for their locator: {waiting}; sent with the locator you gave: {settings}; refused by the server: {refused}. Lines that could not be read: {unreadable}."
    );
    match left_out {
        None => line,
        Some(n) => format!("{line} Lines in the folder left out as sent when heard, or perhaps sent: {n}."),
    }
}

/// One callsign's days, beside its box.
pub fn group(call: &str, days: u64, from: &str, to: &str) -> String {
    let who = if call.is_empty() { "No callsign in the transmissions" } else { call };
    format!("{who}: {days} day(s), {from} to {to}")
}

/// One callsign's days that show no locator, beside their boxes; `grid`: the locator the
/// operator gave them, or empty.
pub fn locate(call: &str, days: u64, from: &str, to: &str, grid: &str) -> String {
    let waiting = group(call, days, from, to);
    if grid.is_empty() {
        waiting
    } else {
        format!("{waiting}, locator {grid}, not sent yet")
    }
}

/// Approved (decisions 273 and 275): added to a callsign whose days are from the chosen folder.
pub const FROM_FOLDER: &str = " (from the folder)";

/// The static words, as the window is given them.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Words {
    pub title: &'static str,
    pub text: &'static str,
    pub button: &'static str,
    pub pause: &'static str,
    pub unavailable: &'static str,
    pub groups_heading: &'static str,
    pub notice: &'static str,
    pub locate_heading: &'static str,
    pub locate_text: &'static str,
    pub locate_from: &'static str,
    pub locate_to: &'static str,
    pub locate_grid: &'static str,
    pub locate_button: &'static str,
    pub folder_summary: &'static str,
    pub folder_text: &'static str,
    pub folder_not_used: &'static str,
    pub folder_first: &'static str,
    pub folder_last: &'static str,
    pub folder_button: &'static str,
}

pub const WORDS: Words = Words {
    title: TITLE,
    text: TEXT,
    button: BUTTON,
    pause: PAUSE,
    unavailable: UNAVAILABLE,
    groups_heading: GROUPS_HEADING,
    notice: NOTICE,
    locate_heading: LOCATE_HEADING,
    locate_text: LOCATE_TEXT,
    locate_from: LOCATE_FROM,
    locate_to: LOCATE_TO,
    locate_grid: LOCATE_GRID,
    locate_button: LOCATE_BUTTON,
    folder_summary: FOLDER_SUMMARY,
    folder_text: FOLDER_TEXT,
    folder_not_used: FOLDER_NOT_USED,
    folder_first: FOLDER_FIRST,
    folder_last: FOLDER_LAST,
    folder_button: FOLDER_BUTTON,
};
