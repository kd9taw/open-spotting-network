//! What the Companion takes from others: the crates it is built from carry no known advisory
//! that applies to it, and the installers carry every crate's licence notice.
//!
//! `companion/THIRD-PARTY-LICENSES` is made from the lock by `notices.rs` each time the
//! Companion is built (`build.rs`), and is never committed.

use std::fs;
use std::path::{Path, PathBuf};

#[path = "../notices.rs"]
mod notices;

use serde_json::Value;

fn here() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// The version of crate `name` in a Cargo.lock, as numbers.
fn locked(lock: &Path, name: &str) -> Vec<Vec<u64>> {
    let text = fs::read_to_string(lock).unwrap();
    let mut found = Vec::new();
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        if line == format!("name = \"{name}\"") {
            let version = lines.next().unwrap().trim_start_matches("version = \"").trim_end_matches('"');
            found.push(version.split('.').map(|n| n.parse().unwrap()).collect());
        }
    }
    found
}

// RUSTSEC-2026-0650 and -0649 are fixed in serde_json 1.0.157, -0659 in 1.0.156. The
// Companion's own lock is the one its installers are built from; the libraries' lock is held
// to the same.
#[test]
fn serde_json_is_past_its_advisories_in_every_lock() {
    for lock in [here().join("Cargo.lock"), here().join("../../Cargo.lock")] {
        let versions = locked(&lock, "serde_json");
        assert!(!versions.is_empty(), "{}", lock.display());
        for v in versions {
            assert!(v >= vec![1, 0, 157], "{} has serde_json {v:?}", lock.display());
        }
    }
}

// The installers carry every crate's licence notice (the owner, 2026-12-14). The file is made
// at build time, never committed: the generator, run on the lock into a folder of its own,
// covers every shipped crate, and Tauri bundles the file the build writes.
#[test]
fn the_third_party_licences_are_generated_for_every_crate_and_bundled() {
    let out = std::env::temp_dir().join(format!("osn-notices-{}", std::process::id()));
    fs::create_dir_all(&out).unwrap();
    let file = out.join("THIRD-PARTY-LICENSES");
    notices::write(&here(), &file);
    let made = fs::read_to_string(&file).unwrap();
    fs::remove_dir_all(&out).unwrap();

    let crates = notices::crates(&here());
    // Both installer systems are covered, and what only one of them uses.
    for name in ["tauri", "serde_json", "ureq", "windows-sys", "webview2-com", "webkit2gtk"] {
        assert!(crates.iter().any(|c| c.name == name), "{name} is not among the shipped crates");
    }
    let texts = made.matches("\n---- Text ").count();
    for c in &crates {
        let line = made.lines().find(|l| l.starts_with(&format!("{} {}: ", c.name, c.version)));
        let line = line.unwrap_or_else(|| panic!("{} {} is not listed", c.name, c.version));
        let (licence, carries) = line.split_once(": ").unwrap().1.split_once("; ").unwrap();
        if let Some(numbers) = carries.strip_prefix("text ") {
            for n in numbers.split(", ") {
                let n: usize = n.parse().unwrap();
                assert!(n >= 1 && n <= texts, "{line}: no text {n}");
            }
        } else {
            assert_eq!(carries, "its published crate carries no licence file", "{line}");
            assert!(licence != "not declared", "{line}: neither a licence text nor a declared licence");
        }
    }

    // The build wrote the same text where Tauri takes it from.
    let built = fs::read_to_string(here().join(notices::FILE)).unwrap_or_default().replace("\r\n", "\n");
    assert!(built == made, "the build did not write {} from the lock as it is", notices::FILE);
    let conf: Value = serde_json::from_str(&fs::read_to_string(here().join("tauri.conf.json")).unwrap()).unwrap();
    assert_eq!(conf["bundle"]["resources"][notices::FILE].as_str(), Some("THIRD-PARTY-LICENSES"), "tauri.conf.json bundles the file");
}
