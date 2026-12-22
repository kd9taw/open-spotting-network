//! The window's notice, consent and "What is sent" text is the owner's decided wording.
//! `fixtures/decided-index.html` holds that wording, in the window's first layout; every
//! paragraph of it has to appear in the window, unchanged and whole. A change of layout may
//! move a paragraph; it may not rewrite, shorten, reorder or drop one. The first-run screen is
//! made of the window's own sentences, with the changes in `FIRST_RUN_REPLACEMENTS` and the
//! sentences in `FIRST_RUN_NEW_SENTENCES`. New words of any other kind are limited to the short
//! lists `NEW_UI` and `NEW_JS`.
//!
//! Until 2026-12-07 the fixture was the first approved window and this file listed each later
//! change to it. On that day the owner asked for shorter, calmer text, and the fixture was
//! rewritten to hold the shortened wording whole (consent wording: the owner approves it
//! before it ships). The sentences on what is published (`PUBLISHED_CALLS`, `REIDENTIFY`) were
//! not shortened. On 2026-12-08 the owner approved one change to the fixture's "Records
//! waiting to be sent" sentence, for the outbox's masking of scores not shown (decision 123).
//! On 2026-12-09 the owner approved new wording for the Settings help line under "WSJT-X UDP
//! address", for decision 132 (follow WSJT-X by default). The same day the owner approved
//! the first-screen sentence on what the program reads (proposal Q3, "Full promise", for
//! Companion 0.3.0, which reads WSJT-X's files), replacing "Listens to WSJT-X on this
//! computer." in the fixture. Later that day the owner approved its JTDX form (review M1),
//! which replaced it in the fixture, and the one-time notice for those upgrading from 0.2.x.
//! On 2026-12-13 the owner approved naming the main switch in the "Station details" sentence
//! on what is sent: "When you save while "Take part in OSN" and "Send contact outcomes"
//! are on, they are also sent", in the fixture and the window.
//! On 2026-12-21 the owner approved "for up to eight days" in place of "for eight days", on how
//! long the server keeps its copy of a score reply: a copy no call followed is to go after about
//! two days (decision 235). In the fixture, the window and the first-run screen.

/// On the first-run screen only: it has no side bar, and nothing has been sent yet
/// (the owner, 2026-12-05 and 2026-12-06). The notice's pointer to "What is sent" becomes
/// the screen's way to stop, which names that section and where it is (Task F point 5; cut
/// approved by the owner 2026-12-07; "to OSN" added by the owner 2026-12-08, when the update
/// check, which the switches do not stop, was added). Since the main switch (the owner,
/// 2026-12-13) it names that switch; DRAFT, the owner approves the wording before release.
const FIRST_RUN_REPLACEMENTS: [(&str, &str); 2] = [
    (r#"The full list is under "What is sent" in the side bar."#, r#"To stop everything it sends to OSN, press "Stop sending" now, or later turn off "Take part in OSN" under "What is sent", in the side bar of the main window."#),
    ("This program is sending your contact outcomes.", "This program sends your contact outcomes."),
];

/// Sentences only the first-run screen has: that nothing is sent until "Carry on" is pressed
/// (the owner, 2026-12-06), and the update check (the owner, 2026-12-08).
const FIRST_RUN_NEW_SENTENCES: [&str; 3] = [
    r#"It starts when you press "Carry on"."#,
    // The update check, which runs whatever the switches say (approved by the owner 2026-12-08).
    "About once a day it asks GitHub whether a newer version exists.",
    "GitHub sees your internet address and nothing else is sent; nothing is installed until you press Install.",
];

/// Words the rebuilt window adds that are not prose: the program's sub-title, section names,
/// and labels for screen readers. Anything else new in the window's HTML fails.
const NEW_UI: [&str; 14] = [
    "for WSJT-X",
    // The first-run screen's other button (decision 87).
    "Carry on",
    "Stations",
    "Station details",
    "Settings",
    "Sections",
    "Sending notice",
    "Stations decoded in the last five minutes",
    "Records waiting to be sent",
    // The update banner's button ("Ask, then install", the owner, 2026-12-08).
    "Install",
    // The one-time notice for those upgrading from 0.2.x, and its button (the owner,
    // 2026-12-09, review M1).
    "0.3.0 reads the files WSJT-X or JTDX writes on this computer instead of holding its network port. What is sent is unchanged.",
    "OK",
    // The main switch and the fold holding the three switches (the owner, 2026-12-13).
    // DRAFT: the owner approves the wording before release.
    "Take part in OSN",
    "Choose what to send",
];

/// Words the window's script adds: switch states and the status strip. `{}` stands for a
/// value filled in. Anything else new in app.js that reads as words fails.
const NEW_JS: [&str; 14] = [
    // Matched against the program's own message, never shown.
    "Hearing",
    "On",
    "Off",
    "Hearing WSJT-X",
    "Waiting for WSJT-X",
    "Not hearing WSJT-X",
    "Sending on",
    "Sending off",
    "No records sent since opened",
    "Records last sent {} UTC",
    // Owner's request 2026-12-06: scores on by default / one Save. The strip while outcomes
    // are not being sent and scores are still asked for.
    "Asking for scores only",
    // The update banner ("Ask, then install", the owner, 2026-12-08).
    "OSN Companion {} is ready.",
    "Installing…",
    // The strip while the clock is behind the moment the first screen was passed (option A,
    // the owner, 2026-12-20). The line above it comes from the program (`core::clock_behind`).
    "Not reading yet",
];

/// The labels of the controls the decided text names. Each must read exactly so.
/// Owner's request 2026-12-06: scores on by default / one Save. "Save" on "Station details"
/// now also sends, so the separate button is gone: a count of 0 proves it absent.
const LABELS: [(&str, usize); 7] = [
    ("Take part in OSN", 1),
    ("Send contact outcomes", 2),
    ("Show scores", 1),
    ("Stop sending", 1),
    ("Carry on", 1),
    ("Delete unsent records", 1),
    ("Send station details", 0),
];

const DECIDED: &str = include_str!("fixtures/decided-index.html");
const DECIDED_JS: &str = include_str!("fixtures/decided-app.js");
const WINDOW: &str = include_str!("../../ui/index.html");
const WINDOW_JS: &str = include_str!("../../ui/app.js");

/// The text of every element named in `tags`, tags inside it stripped, buttons and their
/// labels dropped, entities decoded and white space collapsed. Empty ones are left out.
fn texts(html: &str, tags: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    for tag in tags {
        let (open, close) = (format!("<{tag}"), format!("</{tag}>"));
        let mut rest = html;
        while let Some(at) = rest.find(&open) {
            let after = &rest[at + open.len()..];
            // `<p` must not match `<pre`, nor `<small` match anything longer.
            if !after.starts_with([' ', '>']) {
                rest = after;
                continue;
            }
            let body_at = after.find('>').unwrap() + 1;
            let end = after.find(&close).unwrap_or_else(|| panic!("no {close}"));
            let text = visible(&after[body_at..end]);
            if !text.is_empty() {
                out.push(text);
            }
            rest = &after[end..];
        }
    }
    out
}

fn visible(html: &str) -> String {
    let mut html = html.to_string();
    while let (Some(a), Some(b)) = (html.find("<button"), html.find("</button>")) {
        html.replace_range(a..b + "</button>".len(), " ");
    }
    let mut text = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => text.push(c),
            _ => {}
        }
    }
    let text = text.replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A paragraph's sentences, for saying which ones are missing.
fn sentences(paragraph: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0;
    let b = paragraph.as_bytes();
    for i in 0..b.len() {
        if matches!(b[i], b'.' | b'?') && b.get(i + 1) == Some(&b' ') && b.get(i + 2).is_some_and(|c| c.is_ascii_uppercase() || *c == b'"') {
            out.push(paragraph[start..=i].to_string());
            start = i + 2;
        }
    }
    out.push(paragraph[start..].to_string());
    out
}

/// The fixture's paragraphs.
fn decided() -> Vec<String> {
    texts(DECIDED, &["p", "small"])
}

#[test]
fn the_fixture_holds_the_decided_notice_and_consent_text() {
    let d = decided().join("\n");
    for must in [
        "This program is sending your contact outcomes.",
        "On unless you turn it off. This switch only controls whether scores are displayed",
        "On unless you turn it off. While it is off",
        // The owner approved naming the main switch here on 2026-12-13.
        "When you save while \"Take part in OSN\" and \"Send contact outcomes\" are on, they are also sent",
        "These are what you declare about your own station.",
        "Reads the files WSJT-X or JTDX writes on this computer, and listens to it on the network if you set that up. It never sends it anything, never changes its files, never takes another program's port and never keys your radio.",
    ] {
        assert!(d.contains(must), "{must}");
    }
}

#[test]
fn every_decided_paragraph_is_in_the_window_unchanged_and_whole() {
    let window = texts(WINDOW, &["p", "small"]);
    let mut missing = Vec::new();
    for paragraph in decided() {
        if !window.contains(&paragraph) {
            let all = window.join("\n");
            let lost: Vec<String> = sentences(&paragraph).into_iter().filter(|s| !all.contains(s.as_str())).collect();
            missing.push(format!("PARAGRAPH: {paragraph}\n  sentences not found anywhere: {lost:?}"));
        }
    }
    assert!(missing.is_empty(), "decided text missing or changed:\n{}", missing.join("\n"));
}

/// The first-run screen, from its opening tag to the comment that closes it.
fn first_run() -> &'static str {
    let at = WINDOW.find("id=\"first-run\"").expect("a first-run screen");
    let end = WINDOW[at..].find("<!-- /first-run -->").expect("the first-run screen's closing comment");
    &WINDOW[at..at + end]
}

/// The sentences the first-run screen may show: decided ones, with its own replacement.
fn first_run_sentences() -> Vec<String> {
    decided()
        .iter()
        .flat_map(|p| sentences(p))
        .map(|mut s| {
            for (old, new) in FIRST_RUN_REPLACEMENTS {
                s = s.replace(old, new);
            }
            s
        })
        .chain(FIRST_RUN_NEW_SENTENCES.map(String::from))
        .collect()
}

/// The sentences the first-run screen shows, in order: its heading, then each item's.
fn first_run_shown() -> Vec<String> {
    texts(first_run(), &["h1", "li"]).iter().flat_map(|item| sentences(item)).collect()
}

#[test]
fn each_first_run_replacement_matches_a_decided_sentence() {
    let all: Vec<String> = decided().iter().flat_map(|p| sentences(p)).collect();
    let shown = first_run_shown();
    for (old, new) in FIRST_RUN_REPLACEMENTS {
        assert!(all.iter().any(|s| s == old), "{old}");
        // The heading as well as the list (owner's decision 2026-12-06: hold until answered).
        assert!(shown.iter().any(|s| s == new), "{new}");
        assert!(!shown.iter().any(|s| s == old), "still on the first-run screen: {old}");
    }
}

#[test]
fn the_first_run_screen_shows_the_notice_in_full_in_its_order_in_decided_sentences_only() {
    let allowed = first_run_sentences();
    let shown = first_run_shown();
    for s in &shown {
        assert!(allowed.contains(s), "not a decided sentence: {s}");
    }
    let notice = decided().into_iter().find(|p| p.starts_with("This program is sending")).unwrap();
    let mut last = None;
    for s in sentences(&notice) {
        let s = FIRST_RUN_REPLACEMENTS.iter().fold(s, |s, (old, new)| s.replace(old, new));
        let at = shown.iter().position(|x| *x == s).unwrap_or_else(|| panic!("the notice's sentence is not on the first-run screen: {s}"));
        assert!(last.is_none_or(|l| at > l), "out of the notice's order: {s}");
        last = Some(at);
    }
}

#[test]
fn every_paragraph_item_and_note_in_the_window_is_decided_text() {
    let decided = decided();
    for p in texts(WINDOW, &["p", "small"]) {
        assert!(decided.contains(&p), "not decided text: {p}");
    }
    let first_run = first_run_sentences();
    for s in texts(WINDOW, &["li"]).iter().flat_map(|li| sentences(li)) {
        assert!(first_run.contains(&s), "not decided text: {s}");
    }
}

/// Every run of text between tags, and every label for screen readers or placeholder.
fn segments(html: &str) -> Vec<String> {
    let mut html = html.to_string();
    for (open, close) in [("<!--", "-->"), ("<script", "</script>"), ("<style", "</style>")] {
        while let Some(a) = html.find(open) {
            let b = html[a..].find(close).unwrap() + a + close.len();
            html.replace_range(a..b, " ");
        }
    }
    let mut out = Vec::new();
    for attr in ["aria-label=\"", "placeholder=\"", "title=\"", "alt=\""] {
        for (at, _) in html.match_indices(attr) {
            let v = &html[at + attr.len()..];
            out.push(v[..v.find('"').unwrap()].to_string());
        }
    }
    let mut text = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => {
                in_tag = true;
                out.push(std::mem::take(&mut text));
            }
            '>' => in_tag = false,
            c if !in_tag => text.push(c),
            _ => {}
        }
    }
    out.into_iter().map(|t| visible(&t)).filter(|t| !t.is_empty()).collect()
}

#[test]
fn the_window_adds_no_words_beyond_the_listed_new_ones() {
    let old = segments(DECIDED);
    let prose: Vec<String> = decided().into_iter().chain(first_run_sentences()).collect();
    for s in segments(WINDOW) {
        // An item of the first-run screen may join sentences from different paragraphs.
        let known = old.contains(&s) || NEW_UI.contains(&s.as_str()) || sentences(&s).iter().all(|x| prose.iter().any(|p| p.contains(x.as_str())));
        assert!(known, "new words in the window: {s:?}");
    }
}

/// The string literals in a script that read as words: those starting with a capital, and
/// templates starting with a value and holding a space. `${…}` becomes `{}`.
fn literals(js: &str) -> Vec<String> {
    let (b, mut i, mut out) = (js.as_bytes(), 0, Vec::new());
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'/') => i = js[i..].find('\n').map_or(b.len(), |n| i + n),
            b'/' if b.get(i + 1) == Some(&b'*') => i = js[i..].find("*/").map_or(b.len(), |n| i + n + 2),
            q @ (b'"' | b'\'' | b'`') => {
                let mut s = String::new();
                i += 1;
                while i < b.len() && b[i] != q {
                    if b[i] == b'\\' {
                        s.push(b[i + 1] as char);
                        i += 2;
                    } else if q == b'`' && b[i] == b'$' && b.get(i + 1) == Some(&b'{') {
                        let mut depth = 0;
                        while i < b.len() {
                            match b[i] {
                                b'{' => depth += 1,
                                b'}' => {
                                    depth -= 1;
                                    if depth == 0 {
                                        break;
                                    }
                                }
                                _ => {}
                            }
                            i += 1;
                        }
                        s.push_str("{}");
                        i += 1;
                    } else {
                        let ch = js[i..].chars().next().unwrap();
                        s.push(ch);
                        i += ch.len_utf8();
                    }
                }
                i += 1;
                if s.starts_with(|c: char| c.is_ascii_uppercase()) || (s.starts_with("{}") && s.contains(' ')) {
                    out.push(s);
                }
            }
            _ => i += 1,
        }
    }
    out
}

#[test]
fn the_script_adds_no_words_beyond_the_listed_new_ones() {
    let old = literals(DECIDED_JS);
    assert!(old.contains(&"Saved on this computer.".to_string()), "{old:?}");
    for s in literals(WINDOW_JS) {
        assert!(old.contains(&s) || NEW_JS.contains(&s.as_str()), "new words in app.js: {s:?}");
    }
}

#[test]
fn the_sending_notice_is_on_the_stations_view_and_not_hidden_in_the_page() {
    let at = WINDOW.find("id=\"view-stations\"").expect("a Stations view");
    let end = WINDOW[at..].find("<main").expect("the next view") + at;
    let stations = &WINDOW[at..end];
    let tag_at = stations.find("id=\"sending-notice\"").expect("the sending notice on the Stations view");
    let tag = &stations[..tag_at + stations[tag_at..].find('>').unwrap()];
    let tag = &tag[tag.rfind('<').unwrap()..];
    assert!(!tag.contains(" hidden"), "the notice must not be hidden in the page itself: {tag}");
    let notice = decided().into_iter().find(|p| p.starts_with("This program is sending")).unwrap();
    assert!(texts(stations, &["p"]).contains(&notice));
}

#[test]
fn the_controls_the_decided_text_names_keep_their_labels() {
    let mut labels = texts(WINDOW, &["button"]);
    for (at, _) in WINDOW.match_indices("<span class=\"lbl\">") {
        let v = &WINDOW[at + "<span class=\"lbl\">".len()..];
        labels.push(v[..v.find("</span>").unwrap()].to_string());
    }
    for (label, n) in LABELS {
        assert_eq!(labels.iter().filter(|l| *l == label).count(), n, "{label}: {labels:?}");
    }
}

/// INTEGRATING.md Task F: what every program must tell the operator. Each point, in the
/// words the window uses for it.
#[test]
fn the_window_states_the_seven_points_of_the_guide_and_no_longer_says_no_signal_reports() {
    let window = texts(WINDOW, &["p", "small", "li", "h1"]).join("\n");
    let points: [(&str, &[&str]); 7] = [
        ("1. a record per station called twice, and what it holds", &["Each time you call a station at least twice", "with your callsign on it", "when you first called, the band and mode, your four-character locator, the station you called", "how strongly your radio last decoded it", "how many times you transmitted", "whether a contact was made"]),
        ("2. once a minute: the callsigns decoded, each with its dB, kept up to eight days", &["the callsigns your radio is decoding with how strongly it hears each", "each with how strongly your radio heard it (its signal report in dB)", "with those signal reports, for up to eight days, then only the part for a station you called", "as long as that call's record"]),
        ("3. the internet address", &["The server sees your internet address, as any server does."]),
        ("4. not sent", &["No audio and no logbook are sent."]),
        ("5. how to stop", &["Stop sending", "Send contact outcomes", "Show scores", "in the side bar"]),
        ("6. the full detail", &["https://openspotting.org/your-data"]),
        ("7. removal", &["To have your records removed, write to hello@openspotting.org and name the callsign."]),
    ];
    for (point, phrases) in points {
        for phrase in phrases {
            assert!(window.contains(phrase) || WINDOW.contains(phrase), "Task F point {point}: {phrase:?} not in the window");
        }
    }
    assert!(!WINDOW.to_lowercase().contains("no signal reports"));
}

/// Task F says "before anything is sent": the first-run screen, shown before anything is,
/// states all seven points too (review of 0.2.4, finding 6). Point 5 there is its own
/// "Stop sending" button and where the switches are.
#[test]
fn the_first_run_screen_states_the_seven_points_of_the_guide() {
    let screen = texts(first_run(), &["h1", "li"]).join("\n");
    let points: [(&str, &[&str]); 7] = [
        ("1. a record per station called twice, and what it holds", &["Each time you call a station at least twice", "with your callsign on it", "when you first called, the band and mode, your four-character locator, the station you called", "how strongly your radio last decoded it", "how many times you transmitted", "whether a contact was made"]),
        ("2. once a minute: the callsigns decoded, each with its dB, kept up to eight days", &["the callsigns your radio is decoding with how strongly it hears each", "with those signal reports, for up to eight days, then only the part for a station you called", "as long as that call's record"]),
        ("3. the internet address", &["The server sees your internet address, as any server does."]),
        ("4. not sent", &["No audio and no logbook are sent."]),
        ("5. how to stop", &[r#"turn off "Take part in OSN" under "What is sent", in the side bar of the main window."#]),
        ("6. the full detail", &["The full detail is at https://openspotting.org/your-data."]),
        ("7. removal", &["To have your records removed, write to hello@openspotting.org and name the callsign."]),
    ];
    for (point, phrases) in points {
        for phrase in phrases {
            assert!(screen.contains(phrase), "Task F point {point}: {phrase:?} not on the first-run screen");
        }
    }
    assert!(first_run().contains(">Stop sending</button>"), "Task F point 5: the screen's own way to stop");
}

/// Decision 119 (wording owner-approved 2026-12-07, Companion 0.2.5; corrected on the consent
/// review the same day): each test of the score publishes every call made under its version
/// without the callsign. Said under "What is sent" and on the first-run
/// screen, before anything is sent.
const PUBLISHED_CALLS: &str = "After each test of the score, every call made between the start of the tested version and the test is published without your callsign: a number in its place (the same for all your calls in that test), the hour, band and mode, the score, the signal report, whether a contact was made, and the callsign of the station you called. Published calls cannot be taken back.";

/// The owner, 2026-12-07, on the consent review: wherever consent is given or explained, say
/// that the number may be matched to the operator.
const REIDENTIFY: &str = "Someone who compares these calls with public reception reports, or the station you called, may be able to tell which number is you, and so see all your calls in that test. This is more likely while few operators take part.";

#[test]
fn the_window_and_the_first_run_screen_say_each_test_publishes_its_calls_without_the_callsign() {
    let at = WINDOW.find("id=\"view-sent\"").expect("a What is sent view");
    let sent = &WINDOW[at..];
    let sent = &sent[..sent.find("</main>").unwrap()];
    assert!(texts(sent, &["p"]).contains(&format!("{PUBLISHED_CALLS} {REIDENTIFY}")), "not under \"What is sent\"");
    assert!(texts(first_run(), &["li"]).iter().any(|s| s == PUBLISHED_CALLS), "not on the first-run screen");
    assert!(texts(first_run(), &["li"]).iter().any(|s| s == REIDENTIFY), "the number may be matched: not on the first-run screen");
}

/// The update check runs whatever the switches say (the owner, 2026-12-08), so the first-run
/// screen and "What is sent" both say so, and "everything it sends" is to OSN.
#[test]
fn the_window_and_the_first_run_screen_say_the_update_check_asks_github() {
    let shown = first_run_shown();
    for s in FIRST_RUN_NEW_SENTENCES[1..].iter().chain([&FIRST_RUN_REPLACEMENTS[0].1]) {
        assert!(shown.iter().any(|x| x == s), "not on the first-run screen: {s}");
    }
    let at = WINDOW.find("id=\"view-sent\"").expect("a What is sent view");
    let sent = texts(&WINDOW[at..], &["p"]);
    assert!(sent.iter().any(|p| p.starts_with("About once a day this program also asks GitHub")), "{sent:?}");
}

/// The one-time notice for those who passed the first screen under 0.2.x (the owner,
/// 2026-12-09, review M1): exactly once in the window, in its banner, with its OK button.
#[test]
fn the_upgrade_notice_is_the_owners_sentence_in_a_banner_with_an_ok_button() {
    let notice = "0.3.0 reads the files WSJT-X or JTDX writes on this computer instead of holding its network port. What is sent is unchanged.";
    assert_eq!(WINDOW.matches(notice).count(), 1);
    let banner = &WINDOW[WINDOW.find(r#"<div id="upgrade-notice""#).expect("the banner")..];
    let banner = &banner[..banner.find("</div>").unwrap()];
    assert!(banner.contains(notice) && banner.contains(r#"<button type="button" id="upgrade-ok">OK</button>"#), "{banner}");
    assert!(banner.contains(r#"class="update""#) && banner.contains("hidden"), "the update banner's style, hidden until due");
}

/// The main switch (the owner, 2026-12-13): first under "What is sent", with the three
/// switches and what each sends in a fold that starts closed.
#[test]
fn the_main_switch_comes_first_and_the_three_are_folded_away() {
    let at = WINDOW.find("id=\"view-sent\"").expect("a What is sent view");
    let sent = &WINDOW[at..];
    let main = sent.find("id=\"take-part\"").expect("the main switch");
    let fold = sent.find("<details").expect("a fold");
    let end = sent.find("</details>").unwrap();
    assert!(main < fold);
    assert!(!sent[fold..sent[fold..].find('>').unwrap() + fold].contains(" open"), "the fold starts closed");
    assert!(sent[fold..end].contains("<summary>Choose what to send</summary>"));
    for id in ["send-outcomes\"", "show-scores\"", "send-heard\""] {
        let i = sent.find(&format!("id=\"{id}")).unwrap_or_else(|| panic!("{id}"));
        assert!(fold < i && i < end, "{id} is in the fold");
    }
}
