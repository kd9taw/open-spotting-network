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

#[test]
fn every_case_gives_exactly_the_records_it_expects() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/v0/cases");
    let mut names: Vec<_> = fs::read_dir(&dir).expect("examples/v0/cases").map(|f| f.unwrap().path()).collect();
    names.sort();
    assert!(names.len() >= 20, "the cases are missing from {}", dir.display());
    let failed: Vec<String> = names
        .iter()
        .filter_map(|path| {
            let case: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
            play(&case).err().map(|why| format!("{}: {why}", path.file_name().unwrap().to_string_lossy()))
        })
        .collect();
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}
