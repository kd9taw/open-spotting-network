//! The self-updater's limits: how long it waits on the update address and on a download, and
//! which answers it takes as an update.

use std::time::Duration;

use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{RemoteRelease, RemoteReleaseInner, Result, Update, Updater, UpdaterExt};

/// Where Companion releases are published.
pub const RELEASES: &str = "https://github.com/kd9taw/open-spotting-network/releases";

/// How long the updater waits. Without these it waits for ever: a server that took the
/// connection and went quiet would hold the check thread, or hold an install at "installing",
/// which also stops every later check, until the program is closed.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// The whole check, latest.json included.
    pub check: Duration,
    /// Opening a connection, for the check and the download.
    pub connect: Duration,
    /// The longest wait for the next byte, for the check and the download.
    pub stall: Duration,
    /// The whole download.
    pub download: Duration,
}

/// latest.json is about 2 KB: 30 s is ample on any link that works. A minute without a byte
/// means the server or the link is gone. Two hours lets even a 15 KB/s link fetch the largest
/// installer (the AppImage, about 100 MB); the stall limit is what ends a dead download.
pub const LIMITS: Limits = Limits {
    check: Duration::from_secs(30),
    connect: Duration::from_secs(30),
    stall: Duration::from_secs(60),
    download: Duration::from_secs(2 * 60 * 60),
};

/// The updater the program checks with: bounded by `limits`, and offering only what
/// [`offered`] accepts from the releases at `releases`.
pub fn updater<R: Runtime>(app: &AppHandle<R>, releases: &str, limits: Limits) -> Result<Updater> {
    let releases = releases.to_owned();
    app.updater_builder()
        .timeout(limits.check)
        // Applied to the download too: the update the check makes carries it.
        .configure_client(move |c| c.connect_timeout(limits.connect).read_timeout(limits.stall))
        .version_comparator(move |current, release| release.version > current && offered(&release, &releases))
        .build()
}

/// An update the check found, its download bounded as a whole. (The check's own timeout is
/// not passed on to it by the plugin.)
pub fn bounded(mut update: Update, limits: Limits) -> Update {
    update.timeout = Some(limits.download);
    update
}

/// Whether a release named by the update address may be offered. Never a pre-release
/// (0.4.0-beta1): those are for people who fetch them by hand. And only a Companion release
/// of that very version: every file it names must be under `<releases>/download/companion-v<version>/`,
/// so that if GitHub's "latest" release (where the program asks) is ever another program's,
/// or names files anywhere else, nothing is offered. The signature is checked as well, at
/// download, against the key built into the program.
pub fn offered(release: &RemoteRelease, releases: &str) -> bool {
    if !release.version.pre.is_empty() {
        return false;
    }
    let under = format!("{releases}/download/companion-v{}/", release.version);
    let urls: Vec<&str> = match &release.data {
        RemoteReleaseInner::Dynamic(p) => vec![p.url.as_str()],
        RemoteReleaseInner::Static { platforms } => platforms.values().map(|p| p.url.as_str()).collect(),
    };
    !urls.is_empty() && urls.iter().all(|u| u.starts_with(&under))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::Instant;
    use tauri::async_runtime::block_on;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    // A throwaway key made for this test only (`cargo tauri signer generate`, 2026-12-09), and
    // its signature of FILE; the same pair tools/verify-updater-sig.test.ts uses.
    const PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDVCNDM5RTZGQUY4REE0MEYKUldRUHBJMnZiNTVEV3dBOVhUaG52a1JFb2ZXKzVTYTN1Rno5bWMxWmFGR2lQQVdZRXREajlvUVQK";
    const SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRUHBJMnZiNTVEV3dwbU0xYVpjeFNmcDJES1BWbFp0S3VuSDdwbERCNDRUcDMrWkZKeDlPSkRrWkZyNU1TTDBUQStKSXJURE1tRnJPL0JWazFEWnFBWE12ZjJxYm5zUmdBPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2ODc4MDEyCWZpbGU6aW5zdGFsbGVyLmJpbgpiL0l6LzRQZWptOHVRNmMxYTl5RVBaQzNacVR4OVRVRmpSUHB5WnlwdVFOZWQvL2U0UmtwT2dOMjlWNDZ2bEpWdnkyZFBsQjFiYktwMlRMTGtDcGtBZz09Cg==";
    const FILE: &[u8] = b"OSN updater signature fixture\n";

    const LONG: Duration = Duration::from_secs(60);
    /// Every wait long but the one a test is about.
    const PATIENT: Limits = Limits { check: LONG, connect: LONG, stall: LONG, download: LONG };

    /// A program at version 0.1.0 that asks `endpoint` for updates.
    fn app(endpoint: &str) -> tauri::App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.config_mut().plugins.0.insert(
            "updater".into(),
            serde_json::json!({ "pubkey": PUBKEY, "endpoints": [endpoint], "dangerousInsecureTransportProtocol": true }),
        );
        mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap()
    }

    /// A server that takes every connection and never says a word. Its address.
    fn silent() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for stream in listener.incoming() {
                held.push(stream);
            }
        });
        format!("http://{addr}")
    }

    /// A server whose /latest.json offers `version` with every file at
    /// `<address>/releases/download/<tag>/<file>`, and which sends that file as its name says:
    /// `whole` all of FILE, `stall` a few bytes and then nothing, `drip` a byte at a time,
    /// never ending. Its address.
    fn server(version: &str, tag: &str, file: &str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let url = format!("{base}/releases/download/{tag}/{file}");
        let platform = serde_json::json!({ "url": url, "signature": SIG });
        let latest = serde_json::json!({
            "version": version,
            "platforms": {
                "linux-x86_64": platform, "windows-x86_64": platform,
                "darwin-x86_64": platform, "darwin-aarch64": platform,
            },
        })
        .to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let latest = latest.clone();
                std::thread::spawn(move || answer(stream, &latest));
            }
        });
        base
    }

    fn answer(mut s: TcpStream, latest: &str) {
        let mut request = Vec::new();
        let mut buf = [0u8; 1024];
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            match s.read(&mut buf) {
                Ok(0) | Err(_) => return,
                Ok(n) => request.extend_from_slice(&buf[..n]),
            }
        }
        let path = String::from_utf8_lossy(&request).split_whitespace().nth(1).unwrap_or("").to_owned();
        let head = |len: usize| format!("HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n");
        if path == "/latest.json" {
            let _ = s.write_all(format!("{}{latest}", head(latest.len())).as_bytes());
        } else if path.ends_with("/whole") {
            let _ = s.write_all(head(FILE.len()).as_bytes());
            let _ = s.write_all(FILE);
        } else if path.ends_with("/stall") {
            let _ = s.write_all(head(1000).as_bytes());
            let _ = s.write_all(&[0; 10]);
            std::thread::sleep(LONG * 2);
        } else if path.ends_with("/drip") {
            let _ = s.write_all(head(1_000_000).as_bytes());
            while s.write_all(&[0]).is_ok() {
                std::thread::sleep(Duration::from_millis(100));
            }
        } else {
            let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    }

    /// What a check of the server at `base` offers, the releases taken to be at `<base>/releases`.
    fn check(base: &str, limits: Limits) -> Result<Option<Update>> {
        let app = app(&format!("{base}/latest.json"));
        let updater = updater(app.handle(), &format!("{base}/releases"), limits)?;
        block_on(updater.check())
    }

    fn offered(version: &str, tag: &str) -> Option<String> {
        check(&server(version, tag, "whole"), PATIENT).unwrap().map(|u| u.version)
    }

    /// Downloads what the server at `base` offers. The result and how long it took.
    fn download(base: &str, limits: Limits) -> (Result<Vec<u8>>, Duration) {
        let update = bounded(check(base, limits).unwrap().expect("an update is offered"), limits);
        let start = Instant::now();
        let got = block_on(update.download(|_, _| {}, || {}));
        (got, start.elapsed())
    }

    #[test]
    fn the_limits_are_those_chosen() {
        // A check is a 2 KB file: 30 s is ample on any link that works. A stall of a minute
        // means the server or the link is gone. Two hours lets even a 15 KB/s link fetch the
        // largest installer (the AppImage, about 100 MB).
        assert_eq!(LIMITS.check, Duration::from_secs(30));
        assert_eq!(LIMITS.connect, Duration::from_secs(30));
        assert_eq!(LIMITS.stall, Duration::from_secs(60));
        assert_eq!(LIMITS.download, Duration::from_secs(2 * 60 * 60));
    }

    #[test]
    fn a_check_against_a_server_that_never_answers_ends_with_an_error() {
        let limits = Limits { check: Duration::from_secs(1), ..PATIENT };
        let start = Instant::now();
        let found = check(&silent(), limits);
        assert!(found.is_err(), "a silent server gave {:?}", found.map(|u| u.map(|u| u.version)));
        assert!(start.elapsed() < Duration::from_secs(5), "took {:?}", start.elapsed());
    }

    #[test]
    fn a_download_that_stalls_ends_with_an_error() {
        let limits = Limits { stall: Duration::from_millis(800), ..PATIENT };
        let (got, took) = download(&server("9.9.9", "companion-v9.9.9", "stall"), limits);
        assert!(got.is_err());
        assert!(took < Duration::from_secs(5), "took {took:?}");
    }

    #[test]
    fn a_download_that_never_ends_is_cut_off() {
        let limits = Limits { stall: Duration::from_millis(800), download: Duration::from_secs(2), ..PATIENT };
        let (got, took) = download(&server("9.9.9", "companion-v9.9.9", "drip"), limits);
        assert!(got.is_err());
        assert!(took < Duration::from_secs(6), "took {took:?}");
    }

    #[test]
    fn a_whole_signed_download_still_arrives() {
        let limits = Limits { check: Duration::from_secs(5), connect: Duration::from_secs(5), stall: Duration::from_secs(5), download: Duration::from_secs(10) };
        let (got, _) = download(&server("9.9.9", "companion-v9.9.9", "whole"), limits);
        assert_eq!(got.unwrap(), FILE);
    }

    #[test]
    fn a_newer_full_release_under_its_own_companion_tag_is_offered() {
        assert_eq!(offered("9.9.9", "companion-v9.9.9"), Some("9.9.9".into()));
        assert_eq!(offered("0.0.9", "companion-v0.0.9"), None, "an older version");
    }

    #[test]
    fn a_pre_release_is_never_offered() {
        assert_eq!(offered("9.9.9-beta1", "companion-v9.9.9-beta1"), None);
        assert_eq!(offered("9.9.9-rc.1", "companion-v9.9.9-rc.1"), None);
    }

    #[test]
    fn a_release_that_is_not_this_versions_companion_release_is_refused() {
        // Another program's release in the same repository, as GitHub's "latest".
        assert_eq!(offered("9.9.9", "v9.9.9"), None);
        assert_eq!(offered("9.9.9", "fingerprints-v9.9.9"), None);
        // A Companion tag, but not the version offered.
        assert_eq!(offered("9.9.9", "companion-v9.9.8"), None);
        assert_eq!(offered("9.9.9", "companion-v9.9.9x"), None);
    }

    #[test]
    fn files_anywhere_but_the_releases_are_refused() {
        // The server's own /releases is where these tests keep releases; a file named on
        // another host is refused even under a companion tag.
        let base = server("9.9.9", "companion-v9.9.9", "whole");
        let app = app(&format!("{base}/latest.json"));
        let updater = updater(app.handle(), RELEASES, PATIENT).unwrap();
        assert!(block_on(updater.check()).unwrap().is_none());
    }
}
