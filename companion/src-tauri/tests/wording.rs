//! The window's notice, consent and "What is sent" text is the owner's decided wording.
//! `fixtures/decided-index.html` is the window as the owner approved that wording; every
//! paragraph of it has to appear in the window, unchanged and whole. A change of layout may
//! move a paragraph; it may not rewrite, shorten, reorder or drop one. The only changes
//! allowed are those in `REPLACEMENTS` (and `FIRST_RUN_REPLACEMENTS` on the first-run
//! screen). New words of any other kind are limited to the short lists `NEW_UI` and `NEW_JS`.

/// Words about position that the side-bar layout made untrue, and what replaces each
/// (the owner, 2026-12-05: only these, and the owner approves the exact text before merge).
/// Each is applied to the fixture's text before comparing; any other difference fails.
const REPLACEMENTS: [(&str, &str); 13] = [
    // The notice, on the main view and the first-run screen.
    (r#"The full list is under "What is sent" below."#, r#"The full list is under "What is sent" in the side bar."#),
    // "What is sent": the record box is beside the text, not below it.
    ("one record is written below and later sent", r#"one record is written to "Records waiting to be sent" and later sent"#),
    ("The box below is the file that will be sent", r#"The "Records waiting to be sent" box is the file that will be sent"#),
    // "Show scores" now sits under "What is sent"; the scores show under "Stations".
    ("This switch only controls whether scores are displayed here.", r#"This switch only controls whether scores are displayed under "Stations"."#),
    (r#"described under "What is sent""#, "described on this page"),
    // Owner's request 2026-12-06: scores on by default / one Save.
    ("Off unless you turn it on. This switch", "On unless you turn it off. This switch"),
    (
        r#"They are sent only if "Send contact outcomes" is on and you press "Send station details", and then they are stored with your callsign."#,
        r#"When you save while "Send contact outcomes" is on, they are also sent to the server and stored with your callsign."#,
    ),
    // Owner's request 2026-12-06: no limit. The program no longer stops at 100; the analysis does.
    (
        r#"Records are sent at most every five minutes. Sending stops for good after 100 records that count towards the test and carried a score. After that it stops asking for scores too, unless "Show scores" is on, and then the server keeps no copy. While the server is still learning, it gives no scores, so every record is sent and none of them count towards the 100."#,
        r#"Records are sent at most every five minutes, for as long as "Send contact outcomes" is on. The trial's test counts at most 100 of one operator's calls, so that no one station decides the result; the rest still help the score learn."#,
    ),
    // Owner's decision 2026-12-06: hold until answered. Nothing is sent before the first-run
    // screen is answered, so on the main view sending began with that answer or the switch.
    ("It started doing so when it was first opened.", r#"It started when you pressed "Carry on" or turned on "Send contact outcomes"."#),
    // Decision 117, Companion 0.2.4 (owner-approved 2026-12-06): score requests carry the dB,
    // the server keeps it with its copy of each reply, and "no signal reports" goes.
    (
        "and the callsigns your radio is decoding, and the server keeps its own copy of each reply.",
        "and the callsigns your radio is decoding with how strongly it hears each, and the server keeps them with its own copy of each reply for eight days, then only for a station you called.",
    ),
    (
        "and the callsigns your radio is decoding. The server keeps its own copy of each reply: your callsign, band and mode, the stations scored, and the time.",
        "and the callsigns your radio is decoding, each with how strongly your radio heard it (its signal report in dB). The server keeps its own copy of each reply: your callsign, band and mode, the stations scored with their signal reports, and the time. After eight days it keeps only the part for a station you called, for as long as that call's record.",
    ),
    ("and the callsigns your radio is decoding (no signal reports).", "and the callsigns your radio is decoding, each with how strongly your radio heard it (its signal report in dB)."),    // Decision 119, Companion 0.2.5 (wording owner-approved 2026-12-07, without the sentence on
    // telling which number is you): each test of the score publishes its calls without the callsign.
    ("and each record says you could not see them.", "and each record says you could not see them. After each test of the score, the calls it was tested on are published without your callsign: a number in its place, the hour, band and mode, the score, the signal report, whether a contact was made, and the callsign of the station you called."),
];

/// Whole paragraphs added to the decided text (Companion 0.2.4, so that the window states all
/// seven points of INTEGRATING.md Task F, in the Your data page's words).
const NEW_PARAGRAPHS: [&str; 1] = [
    "No audio and no logbook are sent. To have your records removed, write to hello@openspotting.org and name the callsign. The full detail is at https://openspotting.org/your-data.",
];

/// On the first-run screen only, which has no side bar (the owner, 2026-12-05).
const FIRST_RUN_REPLACEMENTS: [(&str, &str); 3] = [
    (r#"The full list is under "What is sent" in the side bar."#, r#"The full list is under "What is sent", in the side bar of the main window."#),
    // Owner's decision 2026-12-06: hold until answered. On this screen nothing has been sent yet.
    ("This program is sending your contact outcomes.", "This program sends your contact outcomes."),
    (r#"It started when you pressed "Carry on" or turned on "Send contact outcomes"."#, r#"It starts when you press "Carry on"."#),
];

/// Sentences the first-run screen adds (Task F point 5): the site's published words, "the
/// first time it opens" made "now" (the owner, via the lead, 2026-12-06).
const FIRST_RUN_NEW_SENTENCES: [&str; 1] = [
    r#"To stop everything it sends, press "Stop sending" now, or later turn off both switches under "What is sent": "Send contact outcomes" and "Show scores"."#,
];

/// Words the rebuilt window adds that are not prose: the program's sub-title, section names,
/// and labels for screen readers. Anything else new in the window's HTML fails.
const NEW_UI: [&str; 9] = [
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
];

/// Words the window's script adds: switch states and the status strip. `{}` stands for a
/// value filled in. Anything else new in app.js that reads as words fails.
const NEW_JS: [&str; 11] = [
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
];

/// The labels of the controls the decided text names. Each must read exactly so.
/// Owner's request 2026-12-06: scores on by default / one Save. "Save" on "Station details"
/// now also sends, so the separate button is gone: a count of 0 proves it absent.
const LABELS: [(&str, usize); 6] = [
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

/// The fixture's paragraphs with the allowed replacements made, and the added ones.
fn decided() -> Vec<String> {
    texts(DECIDED, &["p", "small"])
        .into_iter()
        .map(|mut p| {
            for (old, new) in REPLACEMENTS {
                p = p.replace(old, new);
            }
            p
        })
        .chain(NEW_PARAGRAPHS.map(String::from))
        .collect()
}

#[test]
fn each_allowed_replacement_matches_the_decided_text_exactly_once() {
    let fixture = texts(DECIDED, &["p", "small"]).join("\n");
    for (old, new) in REPLACEMENTS {
        assert_eq!(fixture.matches(old).count(), 1, "{old}");
        assert!(!fixture.contains(new), "{new}");
    }
    let window = texts(WINDOW, &["p", "small", "li"]).join("\n");
    // An addition keeps the old text as the start of the new: it may stand only inside that.
    for (old, new) in REPLACEMENTS {
        assert!(!window.replace(new, "").contains(old), "still in the window: {old}");
    }
}

#[test]
fn the_fixture_holds_the_decided_notice_and_consent_text() {
    let d = decided().join("\n");
    for must in [
        "This program is sending your contact outcomes.",
        // Owner's request 2026-12-06: scores on by default / one Save.
        "On unless you turn it off. This switch only controls whether scores are displayed",
        "On unless you turn it off. While it is off",
        "When you save while \"Send contact outcomes\" is on, they are also sent",
        // Owner's request 2026-12-06: no limit.
        "The trial's test counts at most 100 of one operator's calls",
        "These are what you declare about your own station.",
        "Listens to WSJT-X on this computer.",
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

#[test]
fn each_first_run_replacement_matches_a_decided_sentence() {
    let all: Vec<String> = decided().iter().flat_map(|p| sentences(p)).collect();
    for (old, new) in FIRST_RUN_REPLACEMENTS {
        assert!(all.iter().any(|s| s == old), "{old}");
        // The heading as well as the list (owner's decision 2026-12-06: hold until answered).
        assert!(texts(first_run(), &["h1", "li"]).iter().any(|s| s == new), "{new}");
        assert!(!texts(first_run(), &["h1", "li"]).iter().any(|s| s == old), "still on the first-run screen: {old}");
    }
}

#[test]
fn the_first_run_screen_shows_the_notice_in_full_in_its_order_in_decided_sentences_only() {
    let allowed = first_run_sentences();
    let shown = texts(first_run(), &["h1", "li"]);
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
    for li in texts(WINDOW, &["li"]) {
        assert!(first_run.contains(&li), "not decided text: {li}");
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
        let known = old.contains(&s) || NEW_UI.contains(&s.as_str()) || prose.iter().any(|p| p.contains(&s));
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
        ("1. a record per station called twice, and what it holds", &["Each time you call a station at least twice", "how strongly your radio last decoded it", "how many times you transmitted", "whether a contact was made"]),
        ("2. once a minute: the callsigns decoded, each with its dB, kept eight days", &["the callsigns your radio is decoding with how strongly it hears each", "each with how strongly your radio heard it (its signal report in dB)", "for eight days, then only for a station you called"]),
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
        ("1. a record per station called twice, and what it holds", &["Each time you call a station at least twice", "the band and mode, your four-character locator", "how strongly your radio last decoded it", "how many times you transmitted", "whether a contact was made"]),
        ("2. once a minute: the callsigns decoded, each with its dB, kept eight days", &["the callsigns your radio is decoding with how strongly it hears each", "for eight days, then only for a station you called"]),
        ("3. the internet address", &["The server sees your internet address, as any server does."]),
        ("4. not sent", &["No audio and no logbook are sent."]),
        ("5. how to stop", &[r#"under "What is sent": "Send contact outcomes" and "Show scores"."#, "in the side bar of the main window"]),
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

/// Decision 119 (wording owner-approved 2026-12-07, Companion 0.2.5): each test of the score
/// publishes its calls without the callsign. Said under "What is sent" and on the first-run
/// screen, before anything is sent.
const PUBLISHED_CALLS: &str = "After each test of the score, the calls it was tested on are published without your callsign: a number in its place, the hour, band and mode, the score, the signal report, whether a contact was made, and the callsign of the station you called.";

#[test]
fn the_window_and_the_first_run_screen_say_each_test_publishes_its_calls_without_the_callsign() {
    let at = WINDOW.find("id=\"view-sent\"").expect("a What is sent view");
    let sent = &WINDOW[at..];
    let sent = &sent[..sent.find("</main>").unwrap()];
    assert!(texts(sent, &["p"]).iter().any(|p| p.ends_with(&format!("each record says you could not see them. {PUBLISHED_CALLS}"))), "not under \"What is sent\"");
    assert!(texts(first_run(), &["li"]).iter().any(|s| s == PUBLISHED_CALLS), "not on the first-run screen");
}
