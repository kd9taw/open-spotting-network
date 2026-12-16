//! Every word the window shows about the history upload is pinned here, as written in
//! `src/history_words.rs`. All of it is DRAFT until the owner approves it (decisions 165 and
//! 167): a change to any of it has to change this file too, so it cannot pass unnoticed.

use osn_companion::history_words::*;

#[test]
fn the_draft_wording_is_exactly_this() {
    assert_eq!(TITLE, "Send my decode history.");
    // DRAFT (decision 212, 2026-12-16): the five sentences from "While \"Send contact
    // outcomes\" is on" to "their text is not sent." are new, from the design's section 5,
    // with its locator sentence changed for decision 210.
    assert_eq!(TEXT, "This reads the ALL.TXT files WSJT-X or JTDX has kept on this computer and sends the server every FT8 and FT4 message in them, as \"Send what my radio decodes\" does, marked as history. It stops where sending what your radio decodes began. While \"Send contact outcomes\" is on, your own transmissions are sent too: the text of each and its audio offset. From them the server works out which stations you called in the past and whether a contact followed, and keeps that with your callsign. These past calls carry no score and are never part of the score's public test. Any locator of six characters or more in a message is cut to its first four characters before it is sent. While \"Send contact outcomes\" is off, your transmissions are read only to learn your callsign and locator on each day, and their text is not sent. A day with no transmission is sent with your callsign and locator as they are set now, and marked so. Days under another callsign are listed here and sent only if you tick them. The files themselves never leave this computer. It runs only when you press the button, and only while \"Take part in OSN\" and \"Send what my radio decodes\" are on; turning either off pauses it. It can be paused, and never runs by itself.");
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
        progress(&Counts { files: 3, megabytes: 412, from: "2022-03-01", sent: 10, held: 2, skipped: 4, settings: 1, refused: 0, unreadable: 7 }),
        "Found 3 file(s), 412 MB, from 2022-03-01. Days sent: 10; already there: 2; under another callsign, not ticked: 4; sent with your callsign and locator as set now: 1; refused by the server: 0. Lines that could not be read: 7."
    );
    assert_eq!(group("Q0OLD", 2, "2021-01-01", "2021-01-02"), "Q0OLD: 2 day(s), 2021-01-01 to 2021-01-02");
    assert_eq!(group("", 1, "2021-01-01", "2021-01-01"), "No callsign in the transmissions: 1 day(s), 2021-01-01 to 2021-01-01");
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
