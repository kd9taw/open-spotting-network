mod support;
use osn_companion::outbox::{body, Outbox, BATCH, CAP};
use osn_outcome::{Init, Record};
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
    assert_eq!(o.sent_counted(), 0);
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
    assert_eq!(o.sent_counted(), 0);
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
    o.settle(&batch, true).unwrap();
    assert_eq!(lines(&o), [serde_json::to_string(&call_record("DL1XYZ", Init::Me)).unwrap()]);

    let batch = o.batch();
    o.clear().unwrap();
    o.add(&[call_record("G4ABC", Init::Me)], true).unwrap();
    o.settle(&batch, true).unwrap();
    assert_eq!(lines(&o).len(), 1, "a record added after the delete is not taken for one that was sent");
}

#[test]
fn only_records_the_gate_counts_go_towards_the_cap_and_the_count_survives_a_restart() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 2, Init::Me);
    fill(&o, 3, Init::Cq);
    fill(&o, 1, Init::Tail);
    o.upload(&Fake::default().status(200), SERVER).unwrap();
    assert_eq!(o.sent_counted(), 3);
    assert_eq!(Outbox::new(dir.path()).sent_counted(), 3);
}

#[test]
fn after_a_hundred_counted_records_are_sent_no_more_are_added() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 99, Init::Me);
    o.upload(&Fake::default().status(200), SERVER).unwrap();
    o.upload(&Fake::default().status(200), SERVER).unwrap();
    assert_eq!((o.sent_counted(), o.text().as_str()), (99, ""));
    assert!(!o.full());

    fill(&o, 1, Init::Me);
    o.upload(&Fake::default().status(200), SERVER).unwrap();
    assert_eq!(o.sent_counted(), CAP);
    assert!(o.full());

    fill(&o, 5, Init::Me);
    fill(&o, 5, Init::Cq);
    assert_eq!(o.text(), "");
    assert_eq!(Outbox::new(dir.path()).sent_counted(), CAP);
}

#[test]
fn records_without_a_score_do_not_count_towards_the_cap() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    let unscored: Vec<_> = (0..CAP + 20)
        .map(|i| {
            let mut r = call_record(&format!("K1A{i:03}"), Init::Me);
            if let Record::Call(c) = &mut r {
                (c.p, c.shown) = (None, None);
            }
            r
        })
        .collect();
    o.add(&unscored, true).unwrap();
    while !o.text().is_empty() {
        o.upload(&Fake::default().status(200), SERVER).unwrap();
    }
    assert_eq!(o.sent_counted(), 0);
    assert!(!o.full());
    fill(&o, 1, Init::Me);
    assert_eq!(lines(&o).len(), 1, "sending goes on");
}

#[test]
fn delete_unsent_empties_the_outbox_and_keeps_the_count() {
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 2, Init::Me);
    o.upload(&Fake::default().status(200), SERVER).unwrap();
    fill(&o, 4, Init::Me);
    o.clear().unwrap();
    assert_eq!(o.text(), "");
    assert_eq!(o.sent_counted(), 2);
}

#[test]
fn a_record_the_server_refused_inside_an_accepted_batch_does_not_use_up_the_allowance() {
    use osn_companion::http::Reply;
    let dir = Dir::new("outbox");
    let o = Outbox::new(dir.path());
    fill(&o, 3, Init::Me);
    let reply = Reply { status: 200, body: r#"{"accepted":2,"refused":[{"i":1,"why":"t: too old"}]}"#.into() };
    o.finish(&o.batch(), Ok(reply)).unwrap();
    assert_eq!(o.sent_counted(), 2);
    assert_eq!(o.text(), "", "refused records are still removed: sending them again would change nothing");
}
