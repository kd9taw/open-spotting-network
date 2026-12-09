mod support;
use osn_companion::outbox::{body, on_screen, Outbox, BATCH};
use osn_outcome::Init;
use support::{call_record, Dir, Fake};

const SERVER: &str = "https://osn.example";

fn lines(o: &Outbox) -> Vec<String> {
    o.text().lines().map(str::to_string).collect()
}

fn fill(o: &Outbox, n: usize, init: Init) {
    let records: Vec<_> = (0..n).map(|i| call_record(&format!("K1A{i:02}"), init)).collect();
    o.add(&records, true).unwrap();
}

#[test]
fn records_are_dropped_not_stored_while_sending_is_off() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    o.add(&[call_record("K1ABC", Init::Me)], false).unwrap();
    assert_eq!(o.text(), "");
    assert!(!dir.path().join("outbox.jsonl").exists());
}

#[test]
fn each_record_is_one_line_of_exactly_its_json() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    let (a, b) = (call_record("K1ABC", Init::Me), call_record("JA1XYZ", Init::Tail));
    o.add(std::slice::from_ref(&a), true).unwrap();
    o.add(std::slice::from_ref(&b), true).unwrap();
    let want = format!("{}\n{}\n", serde_json::to_string(&a).unwrap(), serde_json::to_string(&b).unwrap());
    assert_eq!(o.text(), want);
    assert_eq!(std::fs::read(dir.path().join("outbox.jsonl")).unwrap(), want.as_bytes());
}

#[test]
fn what_is_posted_is_the_lines_shown_and_no_more_than_fifty_at_once() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 60, Init::Cq);
    let before = lines(&o);
    let fake = Fake::default().status(200);
    o.upload(&fake, SERVER).unwrap();
    let sent = fake.requests();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "https://osn.example/v0/outcome");
    assert_eq!(sent[0].1, format!("{{\"records\":[{}]}}", before[..BATCH].join(",")));
    assert_eq!(sent[0].1, body(&before[..BATCH]));
    assert_eq!(lines(&o), before[BATCH..], "exactly the accepted lines are gone");
}

#[test]
fn records_refused_as_invalid_are_removed_and_not_counted() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 3, Init::Me);
    o.upload(&Fake::default().status(400), SERVER).unwrap();
    assert_eq!(o.text(), "");
    fill(&o, 3, Init::Me);
    o.upload(&Fake::default().status(413), SERVER).unwrap();
    assert_eq!(o.text(), "");
}

#[test]
fn records_stay_when_the_server_cannot_be_reached_or_asks_to_wait() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 3, Init::Me);
    let before = o.text();
    for fake in [Fake::default().unreachable(), Fake::default().status(429), Fake::default().status(500), Fake::default().status(503),
        // A server without the service, or one that does not know us: the records are not at fault.
        Fake::default().status(404), Fake::default().status(401), Fake::default().status(405)] {
        assert!(o.upload(&fake, SERVER).is_err());
        assert_eq!(o.text(), before);
    }
}

#[test]
fn an_empty_outbox_asks_the_server_nothing() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    let fake = Fake::default();
    o.upload(&fake, SERVER).unwrap();
    assert!(fake.requests().is_empty());
}

#[test]
fn records_added_or_deleted_while_a_batch_was_in_flight_are_respected() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 2, Init::Me);
    let batch = o.batch();
    o.add(&[call_record("DL1XYZ", Init::Me)], true).unwrap();
    o.settle(&batch).unwrap();
    assert_eq!(lines(&o), [serde_json::to_string(&call_record("DL1XYZ", Init::Me)).unwrap()]);

    let batch = o.batch();
    o.clear().unwrap();
    o.add(&[call_record("G4ABC", Init::Me)], true).unwrap();
    o.settle(&batch).unwrap();
    assert_eq!(lines(&o).len(), 1, "a record added after the delete is not taken for one that was sent");
}

/// The owner, 2026-12-06: no limit. An install that counted records up to 0.2.0 left the
/// count in a file; whatever it says, sending goes on.
#[test]
fn records_keep_being_kept_and_sent_however_many_were_sent_before() {
    for before in [100, 101, 500] {
        let dir = Dir::new("outbox");
        std::fs::write(dir.path().join("sent-counted"), before.to_string()).unwrap();
        let o = Outbox::new(dir.path());
        fill(&o, 2, Init::Me);
        assert_eq!(lines(&o).len(), 2, "after {before}");
        let fake = Fake::default().status(200);
        o.upload(&fake, SERVER).unwrap();
        assert_eq!(fake.requests().len(), 1, "after {before}");
        assert_eq!(o.text(), "");
        fill(&o, 1, Init::Me);
        assert_eq!(lines(&o).len(), 1, "after {before}");
    }
}

#[test]
fn delete_unsent_empties_the_outbox() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 2, Init::Me);
    o.upload(&Fake::default().status(200), SERVER).unwrap();
    fill(&o, 4, Init::Me);
    o.clear().unwrap();
    assert_eq!(o.text(), "");
}

#[test]
fn a_record_the_server_refused_inside_an_accepted_batch_is_removed_with_the_rest() {
    use osn_companion::http::Reply;
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 3, Init::Me);
    let reply = Reply { status: 200, body: r#"{"accepted":2,"refused":[{"i":1,"why":"t: too old"}]}"#.into(), retry_after: None };
    assert_eq!(o.finish(&o.batch(), Ok(reply)), Ok(osn_companion::outbox::Sent::Accepted(2)));
    assert_eq!(o.text(), "", "refused records are still removed: sending them again would change nothing");
}

const SIX_DAYS: u64 = 6 * 86_400;

/// A call record to `dx` whose first transmission was at `t`.
fn record_at(dx: &str, t: u64) -> osn_outcome::Record {
    let mut r = call_record(dx, Init::Me);
    if let osn_outcome::Record::Call(c) = &mut r {
        c.t = t;
    }
    r
}

#[test]
fn at_most_500_records_are_kept_dropping_the_oldest_first() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    let records: Vec<_> = (0..503).map(|i| record_at(&format!("K1A{i:03}"), support::T0 + i)).collect();
    o.add(&records, true).unwrap();
    let before = lines(&o);
    assert_eq!(o.trim(support::T0 + 600).unwrap(), 3);
    assert_eq!(lines(&o), before[3..], "the three oldest went, and nothing else");
    assert_eq!(o.trim(support::T0 + 600).unwrap(), 0);
}

#[test]
fn records_more_than_six_days_old_are_dropped_and_nothing_else() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    let now = support::T0 + SIX_DAYS;
    let records = [
        record_at("K1AAA", now - SIX_DAYS - 1),
        record_at("K1AAB", now - SIX_DAYS),
        record_at("K1AAC", now - SIX_DAYS - 3600),
        record_at("K1AAD", now),
    ];
    o.add(&records, true).unwrap();
    let before = lines(&o);
    assert_eq!(o.trim(now).unwrap(), 2);
    assert_eq!(lines(&o), [before[1].clone(), before[3].clone()], "exactly six days old is kept");
}

#[test]
fn an_outbox_within_both_bounds_is_left_exactly_as_it_is() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 500, Init::Me);
    let before = o.text();
    assert_eq!(o.trim(support::T0 + SIX_DAYS).unwrap(), 0);
    assert_eq!(o.text(), before);
    let empty = Outbox::new(&dir.path().join("none"));
    assert_eq!(empty.trim(support::T0).unwrap(), 0);
    assert!(!dir.path().join("none").exists(), "trimming makes no file");
}

#[test]
fn on_screen_a_score_not_shown_is_masked_and_every_other_byte_is_as_on_disk() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    let shown = call_record("K1ABC", Init::Me);
    let mut withheld = call_record("JA1XYZ", Init::Me);
    let mut none = call_record("DL1XYZ", Init::Me);
    if let (osn_outcome::Record::Call(w), osn_outcome::Record::Call(n)) = (&mut withheld, &mut none) {
        (w.p, w.shown) = (Some(0.125), Some(false));
        (n.p, n.shown) = (None, None);
    }
    o.add(&[shown, withheld, none], true).unwrap();
    let file = o.text();
    let screen = on_screen(&file);
    let (f, s): (Vec<&str>, Vec<&str>) = (file.split_inclusive('\n').collect(), screen.split_inclusive('\n').collect());
    assert_eq!(s.len(), 3);
    assert_eq!(s[0], f[0], "a shown score is shown");
    assert_eq!(s[1], f[1].replace(r#""p":0.125,"#, r#""p":•••,"#), "a withheld score is masked");
    assert_ne!(s[1], f[1]);
    assert_eq!(s[2], f[2], "no score, nothing to mask");
    // What is posted is the file, not the screen.
    assert_eq!(o.batch(), file.lines().map(str::to_string).collect::<Vec<_>>());
}
