//! Shared by the tests: a temporary directory, a fake server, and the datagram builders the
//! WSJT-X library's own tests use.
#![allow(dead_code)]

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use osn_companion::http::{Http, NoReply, Reply};

#[path = "../../../../crates/osn-wsjtx/tests/common/mod.rs"]
pub mod wsjtx;

pub const T0: u64 = 1_796_400_000;

/// A directory under the system's temporary one, removed when dropped.
pub struct Dir(PathBuf);

impl Dir {
    pub fn new(name: &str) -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("osn-companion-{}-{name}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&path).unwrap();
        Dir(path)
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Answers each request with the next queued reply, and remembers what it was sent.
#[derive(Default)]
pub struct Fake {
    replies: Mutex<VecDeque<Result<Reply, String>>>,
    pub seen: Mutex<Vec<(String, String)>>,
    /// Gzip bodies, as sent.
    pub seen_gz: Mutex<Vec<(String, Vec<u8>)>>,
    /// The install key each gzip body was sent with, in order.
    pub seen_keys: Mutex<Vec<String>>,
}

impl Fake {
    pub fn status(self, status: u16) -> Self {
        self.body(status, "{}")
    }
    pub fn body(self, status: u16, body: &str) -> Self {
        self.replies.lock().unwrap().push_back(Ok(Reply { status, body: body.to_string(), retry_after: None }));
        self
    }
    /// A 429 carrying `retry_after` as its Retry-After header, or no such header.
    pub fn limited(self, retry_after: Option<&str>) -> Self {
        self.replies.lock().unwrap().push_back(limited(retry_after));
        self
    }
    pub fn unreachable(self) -> Self {
        self.replies.lock().unwrap().push_back(Err("no route".to_string()));
        self
    }
    pub fn requests(&self) -> Vec<(String, String)> {
        self.seen.lock().unwrap().clone()
    }
    pub fn gz_requests(&self) -> Vec<(String, Vec<u8>)> {
        self.seen_gz.lock().unwrap().clone()
    }
    pub fn keys(&self) -> Vec<String> {
        self.seen_keys.lock().unwrap().clone()
    }
}

impl Http for Fake {
    fn post_json(&self, url: &str, body: &str) -> Result<Reply, NoReply> {
        self.seen.lock().unwrap().push((url.to_string(), body.to_string()));
        Ok(self.replies.lock().unwrap().pop_front().expect("a request the test did not expect")?)
    }
    fn post_gzip(&self, url: &str, key: &str, body: &[u8]) -> Result<Reply, String> {
        self.seen_gz.lock().unwrap().push((url.to_string(), body.to_vec()));
        self.seen_keys.lock().unwrap().push(key.to_string());
        self.replies.lock().unwrap().pop_front().expect("a request the test did not expect")
    }
}

/// A successful score reply with no scores in it. A call makes a record only if one came in
/// the three minutes before it.
pub fn empty_score_reply() -> Result<Reply, String> {
    Ok(Reply { status: 200, body: r#"{"v":1,"ttl":120,"scores":[],"attribution":""}"#.to_string(), retry_after: None })
}

/// A 429 carrying `retry_after` as its Retry-After header, or no such header.
pub fn limited(retry_after: Option<&str>) -> Result<Reply, String> {
    Ok(Reply { status: 429, body: r#"{"why":"limit: try again later"}"#.to_string(), retry_after: retry_after.map(str::to_string) })
}

/// A call record as the tracker would make it.
pub fn call_record(dx: &str, init: osn_outcome::Init) -> osn_outcome::Record {
    osn_outcome::Record::Call(osn_outcome::CallRecord {
        v: 1, call: "W9XYZ".into(), app: "companion/0.1.0".into(), t: T0, band: "20m".into(), mode: "FT8".into(),
        me: "EN52".into(), dx: dx.into(), snr: Some(-12), snr_age: Some(15), ntx: 2, init, p: Some(0.5), shown: Some(true), ok: true, logged: true,
    })
}

/// The status messages of one transmission to K1ABC starting or stopping.
pub fn tx(text: &str, on: bool) -> Vec<u8> {
    wsjtx::status(wsjtx::StatusFields { dx_call: "K1ABC", tx_enabled: true, transmitting: on, tx_message: Some(text), ..Default::default() })
}

/// A decode as WSJT-X sends it at `now`: timed by the start of the FT8 slot it was heard in,
/// which ended just before. The Companion places it 13 seconds into that slot (one clock for
/// every source, the owner, 2026-12-09).
pub fn decode_at(now: u64, snr: i32, message: &str) -> Vec<u8> {
    wsjtx::decode(((now - 13) / 15 * 15 % 86_400) as u32, snr, message)
}
