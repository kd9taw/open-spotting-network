//! Every word the window shows about "what my radio decodes" is pinned here, as written in
//! `src/heard_words.rs`. All of it is DRAFT until the owner approves it (decisions 167 and 275): a
//! change to any of it has to change this file too, so it cannot pass unnoticed.
//!
//! The window's HTML and script hold none of these words: they come from the program, so
//! the decided-wording tests in `wording.rs` still hold for everything else in the window.

use osn_companion::heard_words::*;

#[test]
fn the_draft_wording_is_exactly_this() {
    assert_eq!(FIRST_RUN_BOX, "Also send what my radio decodes.");
    // DRAFT (decisions 202, 210 and 212, 2026-12-16): the sentence from "It also says in which
    // periods you were transmitting" here, and in WHAT_IS_SENT that sentence and the one after
    // it from "While \"Send contact outcomes\" is on", are changed or new; OUTCOMES_TX and
    // DETAILS_POWER are new (review of 8cabdca, should-fix 2 and 6).
    assert_eq!(FIRST_RUN_TEXT, "About once a minute this program sends the server every FT8 and FT4 message your radio decoded: the time, band and frequency, the message as decoded, its signal report, timing and audio offset, with your callsign and four-character locator and this program's name and version. It also says in which periods you were transmitting, with what you sent and the transmit power you entered while \"Send contact outcomes\" is on, and in which your radio heard nothing. These are kept with no time limit as part of an open record of propagation, and may be published with your callsign as the receiver, much as PSK Reporter shows who heard whom. WSJT-X or JTDX keeps reporting to PSK Reporter as before. Untick the box to not send them.");
    assert_eq!(SWITCH, "Send what my radio decodes");
    assert_eq!(NOTICE_HEAD, "This program is sending what your radio decodes.");
    assert_eq!(NOTICE_TEXT, "About once a minute it sends the server every FT8 and FT4 message your radio decoded, with your callsign and four-character locator. These may be published with your callsign as the receiver. The full list is under \"What is sent\" in the side bar.");
    assert_eq!(WHAT_IS_SENT, "On unless you turn it off. While it is off, nothing new is kept or sent. A note of the times and bands sent before, and the copies of days sent from a folder, stay on this computer; the copies are deleted when this program runs 30 days after the day was sent or later. While it is on, about once a minute this program sends the server every FT8 and FT4 message your radio decoded since the last time: the time, band and dial frequency, the message exactly as decoded, its signal report, time offset and audio offset, and whether the decoding program marked it as decoded with a-priori help or as low confidence. With them go your callsign (without prefix or suffix), your four-character locator, the decoding program's name (WSJT-X or JTDX) and this program's name and version. It also says in which periods you were transmitting and in which periods your radio was decoding and heard nothing; some of those empty periods are inferred from the log files rather than seen. While \"Send contact outcomes\" is on, a period you were transmitting in also carries what you sent: the message, with any locator of six characters or more in it cut to four characters, its audio offset, and the transmit power you entered under \"Station details\". Other modes, audio and your logbook are never sent. These are kept with no time limit as part of an open record of propagation, and may be published with your callsign as the receiver, much as PSK Reporter shows who heard whom. WSJT-X or JTDX keeps reporting to PSK Reporter as before. If the server cannot be reached they wait on this computer and are sent later, for up to seven days, or less while very many are waiting; older ones are dropped.");
    assert_eq!(OUTCOMES_TX, "While this and \"Send what my radio decodes\" are both on, what your radio decodes also carries what you sent in each period you were transmitting: the message, with any locator of six characters or more in it cut to four characters, its audio offset, and the transmit power you entered under \"Station details\". It may be published with your callsign as the receiver.");
    assert_eq!(DETAILS_POWER, "While \"Send contact outcomes\" and \"Send what my radio decodes\" are both on, the transmit power also goes with each period you were transmitting in what your radio decodes, which may be published with your callsign as the receiver.");
    assert_eq!(NEW_NOTICE, "New in this version: this program also sends what your radio decodes, every FT8 and FT4 message, with your callsign. \"What is sent\" in the side bar says what that is, and has the switch to turn it off.");
    assert_eq!(PANEL_HEADING, "What your radio decoded, since this program was opened");
    assert_eq!(
        [PANEL_SLOTS, PANEL_DECODES, PANEL_WAITING, PANEL_MISSING, PANEL_UNREADABLE, PANEL_OUT_OF_WINDOW, PANEL_REFUSED, PANEL_DROPPED],
        [
            "Periods sent",
            "Messages sent",
            "Periods waiting to be sent",
            "Periods left out: their messages could not be found",
            "Messages that could not be read",
            "Periods left out as too old or too far ahead",
            "Batches the server refused",
            "Batches dropped unsent: too old, too many, or damaged",
        ]
    );
    assert_eq!(note_off(2), "The server is not collecting decodes now. They are kept and will be tried again in 2 minutes.");
    assert_eq!(note_failed("the server answered 500", 4), "Decodes not sent: the server answered 500. They are kept and will be tried again in 4 minutes.");
    assert_eq!(note_failed(&hour_not_noted("disk full"), 2), "Decodes not sent: the times they are from could not be noted on this computer (disk full). They are kept and will be tried again in 2 minutes.");
    assert_eq!(note_refused(3, 400), "The server refused 3 batch(es) of decodes as invalid (400). They were removed.");
    assert_eq!(note_unwritten("disk full"), "Decodes could not be kept for sending: disk full");
}

/// Decision 167: the wording says decodes may be published with the receiver's callsign.
/// Said wherever the record is explained: the first screen, the notice and "What is sent".
#[test]
fn every_explanation_says_decodes_may_be_published_with_the_callsign() {
    for text in [FIRST_RUN_TEXT, NOTICE_TEXT, WHAT_IS_SENT] {
        assert!(text.contains("may be published with your callsign as the receiver"), "{text}");
    }
    for text in [FIRST_RUN_TEXT, NOTICE_TEXT, WHAT_IS_SENT, NEW_NOTICE] {
        assert!(text.contains("FT8 and FT4"), "{text}");
    }
}

/// The window is given each static string, unchanged.
#[test]
fn the_window_is_given_every_static_string() {
    assert_eq!(
        serde_json::to_value(WORDS).unwrap(),
        serde_json::json!({
            "first_run_box": FIRST_RUN_BOX,
            "first_run_text": FIRST_RUN_TEXT,
            "switch": SWITCH,
            "notice_head": NOTICE_HEAD,
            "notice_text": NOTICE_TEXT,
            "what_is_sent": WHAT_IS_SENT,
            "new_notice": NEW_NOTICE,
            "panel_heading": PANEL_HEADING,
            "outcomes_tx": OUTCOMES_TX,
            "details_power": DETAILS_POWER,
        })
    );
}

/// None of these words is written into the window itself: the program gives them.
#[test]
fn the_window_holds_none_of_the_draft_words_itself() {
    let html = include_str!("../../ui/index.html");
    let js = include_str!("../../ui/app.js");
    for text in [FIRST_RUN_BOX, FIRST_RUN_TEXT, SWITCH, NOTICE_HEAD, NOTICE_TEXT, WHAT_IS_SENT, NEW_NOTICE, PANEL_HEADING, PANEL_SLOTS, OUTCOMES_TX, DETAILS_POWER] {
        assert!(!html.contains(text) && !js.contains(text), "{text}");
    }
    // And it shows each of them, from what it is given.
    for key in ["first_run_box", "first_run_text", "switch", "notice_head", "notice_text", "what_is_sent", "new_notice", "panel_heading", "outcomes_tx", "details_power"] {
        assert!(js.contains(&format!("words.{key}")), "app.js never shows {key}");
    }
    // Under "Send contact outcomes", and under "Station details" after what it says is sent.
    let outcomes = html.find("id=\"send-outcomes\"").unwrap();
    assert!(html[outcomes..].find("id=\"outcomes-tx\"").is_some_and(|at| at < html[outcomes..].find("</div>").unwrap()));
    let details = html.find("id=\"h-details\"").unwrap();
    assert!(html[details..].find("id=\"details-power\"").is_some_and(|at| at < html[details..].find("class=\"fields\"").unwrap()));
}

/// Decisions 202, 210 and 212: what of my transmissions is sent is said, with its condition.
#[test]
fn the_explanations_say_what_of_my_transmissions_is_sent_and_when() {
    assert!(FIRST_RUN_TEXT.contains("with what you sent and the transmit power you entered while \"Send contact outcomes\" is on"));
    // Review should-fix 2 of 8cabdca: said too under "Send contact outcomes" and "Station details".
    for text in [OUTCOMES_TX, DETAILS_POWER] {
        assert!(text.contains("may be published with your callsign as the receiver"), "{text}");
    }
    assert!(OUTCOMES_TX.contains("cut to four characters") && OUTCOMES_TX.contains("transmit power"));
    for must in ["While \"Send contact outcomes\" is on, a period you were transmitting in also carries what you sent", "cut to four characters", "audio offset, and the transmit power you entered"] {
        assert!(WHAT_IS_SENT.contains(must), "{must}");
    }
    for text in [FIRST_RUN_TEXT, WHAT_IS_SENT] {
        assert!(!text.contains("but not what you sent"), "{text}");
    }
}
