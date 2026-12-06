//! The real client against a one-reply server on this machine: the Retry-After header of a
//! 429 reaches the program.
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
