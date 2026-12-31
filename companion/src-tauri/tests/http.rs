//! The real client against a one-reply server on this machine: the Retry-After header of a
//! 429 reaches the program.
mod support;
use std::io::{Read, Write};
use std::net::TcpListener;

use osn_companion::http::{Http, Ureq};

/// Answers one request with `reply`, raw, and gives the address to send it to.
fn serve_once(reply: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut seen = Vec::new();
        let mut buf = [0u8; 4096];
        // Read the head and the two-byte body.
        while !seen.ends_with(b"\r\n\r\n{}") {
            let n = stream.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            seen.extend_from_slice(&buf[..n]);
        }
        stream.write_all(reply.as_bytes()).unwrap();
    });
    format!("http://{addr}/v0/score")
}

#[test]
fn a_429s_retry_after_is_carried_out_of_the_client() {
    let url = serve_once("HTTP/1.1 429 Too Many Requests\r\nretry-after: 1200\r\ncontent-type: application/json\r\ncontent-length: 14\r\nconnection: close\r\n\r\n{\"why\":\"wait\"}");
    let reply = Ureq::default().post_json(&url, "{}").unwrap();
    assert_eq!((reply.status, reply.retry_after.as_deref(), reply.wait_s()), (429, Some("1200"), Some(1200)));
}

#[test]
fn a_reply_without_retry_after_carries_none() {
    let url = serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}");
    let reply = Ureq::default().post_json(&url, "{}").unwrap();
    assert_eq!((reply.status, reply.retry_after.as_deref(), reply.wait_s()), (200, None, None));
}

/// Takes one request, sends its head (lower-cased) down the channel and answers 200. Gives the
/// address to send it to.
fn record_once() -> (String, std::sync::mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut seen = Vec::new();
        let mut buf = [0u8; 4096];
        while !seen.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = stream.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            seen.extend_from_slice(&buf[..n]);
        }
        tx.send(String::from_utf8_lossy(&seen).to_ascii_lowercase()).unwrap();
        stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}").unwrap();
    });
    (format!("http://{addr}/elsewhere"), rx)
}

// A request that carries the install key follows no redirect (decision 175): the key would go
// wherever the answer pointed. The redirect itself comes back as the reply, which is not a yes.
#[test]
fn a_redirect_is_not_followed_with_the_install_key() {
    for status in ["301 Moved Permanently", "302 Found", "303 See Other", "307 Temporary Redirect", "308 Permanent Redirect"] {
        let (elsewhere, heard) = record_once();
        let answer: &'static str = format!("HTTP/1.1 {status}\r\nlocation: {elsewhere}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").leak();
        let url = serve_once(answer);
        let reply = Ureq::default().post_gzip(&url, "the-install-key", b"{}").unwrap();
        assert!(!reply.ok(), "{status}");
        assert_eq!(reply.status, status[..3].parse::<u16>().unwrap());
        // Given time to arrive, nothing reached the other address.
        assert!(heard.recv_timeout(std::time::Duration::from_millis(300)).is_err(), "{status} was followed");
    }
}

// Followed, a POST would become a GET, and the page it lands on would answer for the server.
#[test]
fn a_redirect_of_a_json_post_comes_back_as_the_reply() {
    for (status, located) in [(301, true), (302, true), (302, false), (303, true), (307, true), (307, false), (308, true)] {
        let (server, had) = support::redirecting(status, located);
        let reply = Ureq::default().post_json(&format!("{server}/v0/heard"), "{}").map_err(|e| e.why).unwrap();
        assert_eq!((reply.status, reply.ok()), (status, false), "located: {located}");
        assert_eq!(*had.lock().unwrap(), ["POST /v0/heard HTTP/1.1"], "{status}");
    }
}

// Decision 273: only a request that certainly never left lets its hours out of the note.
#[test]
fn a_request_that_never_left_is_told_from_a_reply_lost() {
    let never_left = |url: &str| Ureq::default().post_json(url, "{}").err().map(|e| e.never_left);
    // Refused: nobody listens on a port just closed. Not found: a name reserved never to exist.
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    assert_eq!(never_left(&format!("http://{closed}/")), Some(true));
    assert_eq!(never_left("http://no-such-host.invalid/"), Some(true));
    // Said as it always was.
    for url in [format!("http://{closed}/"), "http://no-such-host.invalid/".into()] {
        let said = [Ureq::default().post_json(&url, "{}").err().unwrap().why, Ureq::default().post_gzip(&url, "k", b"").err().unwrap()];
        assert!(said.iter().all(|w| w.starts_with("io: ")), "{said:?}");
    }
    // Taken and never answered, and answered with something that is not HTTP.
    assert_eq!(never_left(&serve_once("")), Some(false));
    assert_eq!(never_left(&serve_once("nonsense\r\n\r\n")), Some(false));
}

// A connection kept from an earlier request: the second request leaves on it without a new one.
#[test]
fn a_request_lost_on_a_kept_connection_did_leave() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let mut seen = Vec::new();
        while !seen.ends_with(b"\r\n\r\n{}") {
            let n = stream.read(&mut buf).unwrap();
            seen.extend_from_slice(&buf[..n]);
        }
        stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}").unwrap();
        // The second request arrives here, and the connection closes without a reply.
        let _ = stream.read(&mut buf);
    });
    let http = Ureq::default();
    let url = format!("http://{addr}/");
    http.post_json(&url, "{}").unwrap();
    assert!(!http.post_json(&url, "{}").err().unwrap().never_left);
}
