//! The third-party licence notices the installers carry (the owner, 2026-12-14): every crate
//! from crates.io the Companion is built with, its declared licence, and each licence and notice
//! file its published crate carries. Made from the lock at build time by `build.rs`, and never
//! committed; `tests/third_party.rs` checks it.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

/// Where the file is written, from the Companion's crate folder; `tauri.conf.json` bundles it
/// from here.
pub const FILE: &str = "../THIRD-PARTY-LICENSES";

/// The systems the installers are built for.
const TARGETS: [&str; 3] = ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "aarch64-apple-darwin"];

pub struct Crate {
    pub name: String,
    pub version: String,
    licence: String,
    dir: PathBuf,
}

/// Every crate from crates.io the Companion is built with on any of `TARGETS`: what it depends
/// on and what builds it, not what only its tests use.
pub fn crates(manifest_dir: &Path) -> Vec<Crate> {
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let mut found: BTreeMap<(String, String), Crate> = BTreeMap::new();
    for target in TARGETS {
        let out = Command::new(&cargo)
            .args(["metadata", "--format-version", "1", "--locked", "--filter-platform", target])
            .current_dir(manifest_dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "cargo metadata: {}", String::from_utf8_lossy(&out.stderr));
        let meta: Value = serde_json::from_slice(&out.stdout).unwrap();
        let packages: BTreeMap<&str, &Value> = meta["packages"].as_array().unwrap().iter().map(|p| (p["id"].as_str().unwrap(), p)).collect();
        let nodes: BTreeMap<&str, &Value> = meta["resolve"]["nodes"].as_array().unwrap().iter().map(|n| (n["id"].as_str().unwrap(), n)).collect();
        let root = meta["resolve"]["root"].as_str().unwrap();
        let mut seen = BTreeSet::from([root]);
        let mut queue = VecDeque::from([root]);
        while let Some(id) = queue.pop_front() {
            for dep in nodes[id]["deps"].as_array().unwrap() {
                let shipped = dep["dep_kinds"].as_array().unwrap().iter().any(|k| k["kind"].as_str() != Some("dev"));
                let dep_id = dep["pkg"].as_str().unwrap();
                if shipped && seen.insert(dep_id) {
                    queue.push_back(dep_id);
                }
            }
        }
        for id in seen {
            let p = packages[id];
            if p["source"].is_null() {
                continue; // OSN's own crates, under its own licence.
            }
            let name = p["name"].as_str().unwrap().to_string();
            let version = p["version"].as_str().unwrap().to_string();
            let licence = p["license"].as_str().unwrap_or("not declared").to_string();
            let dir = Path::new(p["manifest_path"].as_str().unwrap()).parent().unwrap().to_path_buf();
            found.entry((name.clone(), version.clone())).or_insert(Crate { name, version, licence, dir });
        }
    }
    found.into_values().collect()
}

/// The licence and notice files a crate's published package carries, by name, with their text
/// in a form that does not change with the system it is read on.
fn licence_files(dir: &Path) -> Vec<(String, String)> {
    let is_notice = |name: &str| {
        let lower = name.to_ascii_lowercase();
        ["licen", "copying", "notice", "unlicense", "copyright"].iter().any(|p| lower.starts_with(p)) && !lower.ends_with(".rs")
    };
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        if !is_notice(&name) {
            continue;
        }
        if path.is_dir() {
            for inner in fs::read_dir(&path).unwrap() {
                let inner = inner.unwrap().path();
                if inner.is_file() {
                    files.push((format!("{name}/{}", inner.file_name().unwrap().to_string_lossy()), inner));
                }
            }
        } else {
            files.push((name, path));
        }
    }
    files.sort();
    files.into_iter().map(|(name, path)| (name, tidy(&String::from_utf8_lossy(&fs::read(path).unwrap())))).collect()
}

/// Line ends as LF, no trailing spaces, no blank lines at either end.
fn tidy(text: &str) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim_end).collect();
    lines.join("\n").trim_matches('\n').to_string()
}

/// The file's text, made from the lock as it is now.
fn text(manifest_dir: &Path) -> String {
    let crates = crates(manifest_dir);
    // Each distinct text once, numbered in order of first use, with who carries it.
    let mut texts: Vec<(String, Vec<String>)> = Vec::new();
    let mut list = String::new();
    for c in &crates {
        let mut used = Vec::new();
        for (file, text) in licence_files(&c.dir) {
            let at = match texts.iter().position(|(t, _)| *t == text) {
                Some(at) => at,
                None => {
                    texts.push((text, Vec::new()));
                    texts.len() - 1
                }
            };
            texts[at].1.push(format!("{} {} ({file})", c.name, c.version));
            used.push((at + 1).to_string());
        }
        let carries = if used.is_empty() {
            "its published crate carries no licence file".to_string()
        } else {
            format!("text {}", used.join(", "))
        };
        list += &format!("{} {}: {}; {carries}\n", c.name, c.version, c.licence);
    }
    let mut out = String::new();
    out += "Third-party licences in the OSN Companion\n\n";
    out += &format!(
        "The OSN Companion is built from the {} Rust crates listed below, used as published on\n\
         crates.io and not modified. The source of each, as built, is at\n\
         https://crates.io/crates/<name>/<version>. Each is listed with the licence its authors\n\
         declare and the licence and notice files its published crate carries; those texts follow\n\
         the list in full, each distinct text once.\n\n\
         This file is made from companion/src-tauri/Cargo.lock when the Companion is built.\n\n",
        crates.len()
    );
    out += "Crates\n======\n\n";
    out += &list;
    out += "\nLicence texts\n=============\n";
    for (i, (text, users)) in texts.iter().enumerate() {
        out += &format!("\n---- Text {}, carried by: {}\n\n{text}\n", i + 1, users.join(", "));
    }
    out
}

/// Writes the file for the lock in `manifest_dir` to `out`, unless it already holds that text.
pub fn write(manifest_dir: &Path, out: &Path) {
    let made = text(manifest_dir);
    if fs::read_to_string(out).ok().as_deref() != Some(made.as_str()) {
        fs::write(out, made).unwrap();
    }
}
