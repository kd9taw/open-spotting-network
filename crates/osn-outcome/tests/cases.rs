//! Runs every case in `examples/v0/cases/` through the library and requires exactly the
//! records each case expects. The cases are plain JSON so that a program in any language
//! can run the same ones against its own port of these rules.

use std::fs;
use std::path::Path;

use osn_outcome::{has_fresh_reply, Score, Tracker};
use serde_json::Value;

fn text<'a>(e: &'a Value, key: &str) -> &'a str {
    e[key].as_str().unwrap_or_else(|| panic!("{key} must be text in {e}"))
}

fn number(e: &Value, key: &str) -> u64 {
    e[key].as_u64().unwrap_or_else(|| panic!("{key} must be a whole number in {e}"))
}

fn score(e: &Value) -> Option<Score> {
    let s = e.get("score")?;
    Some(Score { p: s["p"].as_f64().expect("score.p") as f32, shown: s["shown"].as_bool().expect("score.shown") })
}

/// Plays one case. Returns what went wrong, or nothing.
fn play(case: &Value) -> Result<(), String> {
    let me = &case["station"];
    let mut tracker = Tracker::new(text(me, "call"), text(me, "locator"), text(me, "app"));
    let mut replies = Vec::new();
    for e in case["events"].as_array().expect("events") {
        let t = number(e, "t");
        match text(e, "event") {
            "cq" => tracker.on_cq(t),
            "tx" => tracker.on_tx(t, text(e, "to"), text(e, "band"), text(e, "mode"), score(e)),
            "decode" => {
                let snr = e["snr"].as_i64().expect("snr") as i32;
                tracker.on_decode(t, text(e, "from"), snr, e["toMe"].as_bool().expect("toMe"), text(e, "band"))
            }
            "logged" => tracker.on_logged(t, text(e, "call"), text(e, "band"), text(e, "mode")),
            "signOff" => tracker.on_sign_off(t, text(e, "from"), text(e, "band"), text(e, "mode")),
            "bandClick" => tracker.on_band_click(t, text(e, "call"), text(e, "band"), text(e, "mode"), text(e, "surface"), text(e, "rule"), score(e)),
            "scoreReply" => replies.push(t),
            "tick" => {
                // Written out and read back, as the server would receive it.
                let got: Vec<Value> = tracker
                    .tick(t)
                    .into_iter()
                    .filter(|r| has_fresh_reply(r, &replies))
                    .map(|r| serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap())
                    .collect();
                if Value::Array(got.clone()) != e["expect"] {
                    return Err(format!("tick at {t}: expected {}, got {}", e["expect"], Value::Array(got)));
                }
            }
            other => return Err(format!("unknown event {other}")),
        }
    }
    Ok(())
}

fn cases() -> Vec<(String, Value)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/v0/cases");
    let mut names: Vec<_> = fs::read_dir(&dir).expect("examples/v0/cases").map(|f| f.unwrap().path()).collect();
    names.sort();
    assert!(names.len() >= 20, "the cases are missing from {}", dir.display());
    names.iter().map(|p| (p.file_name().unwrap().to_string_lossy().into_owned(), serde_json::from_str(&fs::read_to_string(p).unwrap()).unwrap())).collect()
}

#[test]
fn every_case_gives_exactly_the_records_it_expects() {
    let failed: Vec<String> = cases().iter().filter_map(|(name, case)| play(case).err().map(|why| format!("{name}: {why}"))).collect();
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

/// Band changes are withdrawn: a program that makes none skips `bandClick` events and `qsy`
/// records, as examples/v0/README.md says, and must pass every case all the same.
#[test]
fn every_case_holds_without_the_band_changes() {
    let mut skipped = 0;
    for (name, mut case) in cases() {
        let events = case["events"].as_array_mut().unwrap();
        let all = events.len();
        events.retain(|e| e["event"] != "bandClick");
        skipped += all - events.len();
        for e in events.iter_mut().filter(|e| e["event"] == "tick") {
            e["expect"].as_array_mut().unwrap().retain(|r| r["kind"] != "qsy");
        }
        assert_eq!(play(&case), Ok(()), "{name}");
    }
    assert!(skipped >= 4);
}
