//! Every word the window shows about the history upload is pinned here, as written in
//! `src/history_words.rs`. What is still DRAFT is marked so there; the owner approves it (decisions
//! 165, 167 and 275): a change to any of it has to change this file too, so it cannot pass unnoticed.

use osn_companion::history_words::*;

#[test]
fn the_draft_wording_is_exactly_this() {
    assert_eq!(TITLE, "Send my decode history.");
    // DRAFT (decision 212, 2026-12-16): the five sentences from "While \"Send contact
    // outcomes\" is on" to "their text is not sent." are new, from the design's section 5,
    // with its locator sentence changed for decision 210.
    assert_eq!(TEXT, "This reads the ALL.TXT files WSJT-X or JTDX has kept on this computer, and those in a folder you choose, and sends the server every FT8 and FT4 message in them, as \"Send what my radio decodes\" does, marked as history. It stops where sending what your radio decodes began, except for files in a folder you choose: from those it sends the days you name, but not what this program already sent as it was heard. While \"Send contact outcomes\" is on, your own transmissions are sent too: the text of each and its audio offset. From them the server works out which stations you called in the past and whether a contact followed, and keeps that with your callsign. These past calls carry no score and are never part of the score's public test. Any locator of six characters or more in a message is cut to its first four characters before it is sent. While \"Send contact outcomes\" is off, your transmissions are read only to learn your callsign and locator on each day, and their text is not sent. A day whose transmissions show no locator takes the one from your nearest transmission under the same callsign on another day. If there is none, or the day has no transmission at all, the day is sent only once you have confirmed or typed its locator, and marked so; a day with no transmission goes under the callsign set now. Days under another callsign are listed here and sent only if you tick them. The files themselves never leave this computer. It runs only when you press the button, and only while \"Take part in OSN\" and \"Send what my radio decodes\" are on; turning either off pauses it. It can be paused, and never runs by itself.");
    assert_eq!(BUTTON, "Send history");
    assert_eq!(PAUSE, "Pause");
    assert_eq!(UNAVAILABLE, "To send your decode history, turn on \"Take part in OSN\" and \"Send what my radio decodes\".");
    assert_eq!(GROUPS_HEADING, "Days under another callsign, sent only if ticked:");
    // DRAFT (decision 212, answer 5): the design's text, unchanged.
    assert_eq!(NOTICE, "New in this version: \"Send history\" also sends the text of your own past transmissions, so the server can work out which stations you called. Days already sent are sent again and take the place of the earlier copy. Nothing is sent until you press \"Send history\".");
    assert_eq!(READING, "Reading the files on this computer.");
    assert_eq!(NOTE_SWITCHED_OFF, "Paused: \"Take part in OSN\" or \"Send what my radio decodes\" was turned off. Press \"Send history\" to go on.");
    assert_eq!(NOTE_PAUSED, "Paused. Press \"Send history\" to go on.");
    assert_eq!(NOTE_NO_STATION, "Your callsign and locator are not known yet. Start WSJT-X or JTDX with My Call and My Grid set, then press \"Send history\" again.");
    assert_eq!(NOTE_NO_FILES, "No ALL.TXT files were found on this computer.");
    assert_eq!(NOTE_KEY_UNREADABLE, "History cannot be sent: this install's key file (install-key, beside the settings) could not be read. It has been left as it is, and nothing was sent.");
    assert_eq!(NOTE_KEY_UNSAVED, "History cannot be sent: this install's key could not be saved beside the settings, so nothing was sent. Check that the folder can be written to, then open the program again.");
    assert_eq!(NOTE_KEY_UNMADE, "History cannot be sent: this computer gave no random number for this install's key, so nothing was sent. Open the program again to try once more.");
    assert_eq!(NOTE_SERVER_NOT_OSN, "History cannot be sent: it goes only to https://api.openspotting.org, and the Server in Settings is set to another address, so nothing was sent.");
    assert_eq!(note_stopped("the server answered 503"), "Paused: the server answered 503. Press \"Send history\" to go on.");
    assert_eq!(note_unreadable_file("denied"), "The files could not be read: denied");
    assert_eq!(
        progress(&Counts { files: 3, megabytes: 412, from: "2022-03-01", sent: 10, held: 2, skipped: 4, waiting: 5, settings: 1, refused: 0, unreadable: 7, left_out: None }),
        "Found 3 file(s), 412 MB, from 2022-03-01. Days sent: 10; already there: 2; under another callsign, not ticked: 4; waiting for their locator: 5; sent with the locator you gave: 1; refused by the server: 0. Lines that could not be read: 7."
    );
    assert_eq!(group("Q0OLD", 2, "2021-01-01", "2021-01-02"), "Q0OLD: 2 day(s), 2021-01-01 to 2021-01-02");
    assert_eq!(group("", 1, "2021-01-01", "2021-01-01"), "No callsign in the transmissions: 1 day(s), 2021-01-01 to 2021-01-01");
}

/// Approved (decisions 270, 273 and 275): days that show no locator, and the folder the operator can choose.
#[test]
fn the_wording_approved_with_decision_275_is_exactly_this() {
    assert_eq!(LOCATE_HEADING, "Days that do not show where you were:");
    assert_eq!(LOCATE_TEXT, "On these days your transmissions show no locator. Nothing of them is sent until you give it. Each box starts with the locator set in WSJT-X or JTDX now: correct it if you were somewhere else, change the dates if you moved, and press \"Use this locator\". Then press \"Send history\" again. Once a day has been sent, its locator cannot be changed here.");
    assert_eq!((LOCATE_FROM, LOCATE_TO, LOCATE_GRID, LOCATE_BUTTON), ("From", "to", "Locator", "Use this locator"));
    assert_eq!(locate("KH1/Q0DX", 5, "2026-11-01", "2026-11-05", ""), "KH1/Q0DX: 5 day(s), 2026-11-01 to 2026-11-05");
    assert_eq!(locate("KH1/Q0DX", 5, "2026-11-01", "2026-11-05", "AJ10"), "KH1/Q0DX: 5 day(s), 2026-11-01 to 2026-11-05, locator AJ10, not sent yet");
    assert_eq!(not_a_locator("AJ1"), "\"AJ1\" is not a locator. Type two letters from A to R and two digits, such as FN31.");
    assert_eq!(NO_SUCH_DAYS, "None of the days listed is between those dates.");
    assert_eq!(FOLDER_SUMMARY, "Files from a trip or another computer");
    assert_eq!(FOLDER_TEXT, "Copy the ALL.TXT files, names unchanged, into one folder on this computer, or folders directly inside it. Give its path and the first and last day of the trip (UTC). Lines already sent are left out. This program keeps a copy of each day sent, with your own transmissions if those were sent, on this computer, and deletes it when it runs 30 days after that or later.");
    assert_eq!(FOLDER_NOT_USED, "Nothing was sent: what is in these boxes is not in use yet. Press \"Use this folder\", then \"Send history\" again.");
    assert_eq!(TRIP_TOO_LONG, "A trip can be at most 366 days long. Send a longer one in parts.");
    assert_eq!(FOLDER_BUTTON, "Use this folder");
    assert_eq!(folder_now("/trip", "2026-11-08", "2026-11-12"), "Also read when you press \"Send history\", until this program is closed: /trip, from 2026-11-08 to 2026-11-12");
    assert_eq!(no_folder("/trip"), "There is no folder at /trip.");
    assert_eq!(no_files_in("/trip"), "No ALL.TXT file of WSJT-X or JTDX was found in /trip, or in the folders directly inside it. The files must have the names the programs give them, such as ALL.TXT, 2026-11-ALL.TXT or 202611_ALL.TXT.");
    assert_eq!(NEED_DATES, "Give the first and the last day of the trip, as UTC dates. Without both, nothing in the folder is read.");
    assert_eq!(DATES_REVERSED, "The first day of the trip is after the last. Put them in order.");
    assert_eq!((FOLDER_FIRST, FOLDER_LAST, FROM_FOLDER), ("First day", "Last day", " (from the folder)"));
    assert!(progress(&Counts { files: 1, megabytes: 1, from: "2026-11-08", sent: 1, held: 0, skipped: 0, waiting: 0, settings: 0, refused: 0, unreadable: 0, left_out: Some(15) })
        .ends_with(" Lines in the folder left out as sent when heard, or perhaps sent: 15."));
    assert_eq!(NOTE_HOURS_LOST, "This program's note of the hours it sent as they were heard was lost or cannot be read. For the time before that, a line in the folder is left out wherever it may have been sent already.");
    assert_eq!(note_left_as_held(2), "2 day(s) of the trip were not sent. The server already holds a part of them that this program can no longer check, or must not send again while \"Send contact outcomes\" is off. What it holds is left as it is.");
    assert_eq!(note_not_sent_live(5), "The files on this computer hold 5 day(s) that were not sent, because this program was closed or not sending then. To send them, give the folder they are in and the first and last day under \"Files from a trip or another computer\".");
    assert_eq!(note_stopped(&day_not_kept("disk full")), "Paused: a copy of the day could not be kept on this computer (disk full). Press \"Send history\" to go on.");
}

/// The rules the owner set (decisions 165 and 167 e) are said where the button is.
#[test]
fn the_text_says_it_never_runs_by_itself_and_the_files_stay_here() {
    for must in ["never runs by itself", "The files themselves never leave this computer", "FT8 and FT4", "their text is not sent", "sent only if you tick them", "turning either off pauses it"] {
        assert!(TEXT.contains(must), "{must}");
    }
}

/// Decisions 210 and 212: what is sent of my transmissions is said where the button is.
#[test]
fn the_text_says_what_of_my_transmissions_is_sent_and_when() {
    for must in ["While \"Send contact outcomes\" is on, your own transmissions are sent too", "cut to its first four characters", "never part of the score's public test", "While \"Send contact outcomes\" is off"] {
        assert!(TEXT.contains(must), "{must}");
    }
    assert!(!TEXT.contains("exactly as sent"), "a locator is cut (decision 210)");
}
