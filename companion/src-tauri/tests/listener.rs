mod support;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use osn_companion::core::Core;
use osn_companion::listener::{bind, listen, BindError};
use support::wsjtx::*;
use support::{decode_at, empty_score_reply, tx, Dir};

#[test]
fn datagrams_sent_to_the_listener_over_loopback_become_an_outcome_record() {
    let dir = Dir::new("listener");
    let mut core = Core::open(&dir.path().join("config"), &dir.path().join("data")).unwrap();
    let mut settings = core.settings().clone();
    settings.send_outcomes = true;
    core.save_settings(settings).unwrap();
    let core = Arc::new(Mutex::new(core));

    let socket = bind("127.0.0.1", 0).unwrap();
    let to = socket.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let thread = {
        let (core, stop) = (core.clone(), stop.clone());
        std::thread::spawn(move || listen(&core, &socket, Duration::from_millis(50), &stop))
    };

    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
    // A call makes a record only after a score reply.
    core.lock().unwrap().score_done(now, empty_score_reply());
    let wsjtx = UdpSocket::bind("127.0.0.1:0").unwrap();
    let mut packets = vec![status(StatusFields::default()), decode_at(now, -12, "CQ K1ABC FN42")];
    for on in [true, false, true, false] {
        packets.push(tx("K1ABC W9XYZ EN52", on));
    }
    // The contact ends a little after "now", so that it is not before the first transmission.
    packets.push(qso_logged(now + 5, "K1ABC", 14_074_000, "FT8", "", now));
    for p in &packets {
        wsjtx.send_to(p, to).unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }

    let deadline = Instant::now() + Duration::from_secs(10);
    let outbox = loop {
        let text = core.lock().unwrap().view(now).outbox;
        if !text.is_empty() || Instant::now() > deadline {
            break text;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    stop.store(true, Ordering::Relaxed);
    thread.join().unwrap();

    let record: serde_json::Value = serde_json::from_str(outbox.trim_end()).expect("one record in the outbox");
    assert_eq!(record["kind"], "call");
    assert_eq!((&record["dx"], &record["band"], &record["mode"], &record["me"]), (&"K1ABC".into(), &"20m".into(), &"FT8".into(), &"EN52".into()));
    assert_eq!((&record["ntx"], &record["ok"], &record["snr"]), (&2.into(), &true.into(), &(-12).into()));
    assert!(core.lock().unwrap().view(now).listener.ok);
}

#[test]
fn two_listeners_on_a_multicast_group_both_hear_what_is_sent_to_it() {
    let Ok(a) = bind("224.0.0.1", 0) else {
        eprintln!("no multicast on this machine; not checked");
        return;
    };
    let port = a.local_addr().unwrap().port();
    let b = bind("224.0.0.1", port).expect("a second program on the same group and port");
    // As WSJT-X sends to a group: from its own port, on the loopback interface.
    let wsjtx = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, Some(socket2::Protocol::UDP)).unwrap();
    wsjtx.set_multicast_if_v4(&Ipv4Addr::LOCALHOST).unwrap();
    wsjtx.set_multicast_loop_v4(true).unwrap();
    let wsjtx: UdpSocket = wsjtx.into();
    wsjtx.send_to(b"heartbeat", (Ipv4Addr::new(224, 0, 0, 1), port)).unwrap();
    for listener in [&a, &b] {
        listener.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut buf = [0u8; 64];
        let (n, _) = listener.recv_from(&mut buf).expect("each program on the group gets the datagram");
        assert_eq!(&buf[..n], b"heartbeat");
    }
}

#[test]
fn a_unicast_port_already_held_is_reported_taken_rather_than_shared() {
    let a = bind("127.0.0.1", 0).unwrap();
    let port = a.local_addr().unwrap().port();
    assert!(matches!(bind("127.0.0.1", port), Err(BindError::Taken(_))));
}

/// GridTracker holds WSJT-X's port on every address with SO_REUSEADDR. Binding beside it
/// would leave one of the two hearing nothing, with no error.
fn hold_for_sharing(ip: Ipv4Addr, port: u16) -> std::io::Result<socket2::Socket> {
    let s = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, Some(socket2::Protocol::UDP))?;
    s.set_reuse_address(true)?;
    s.bind(&SocketAddr::new(ip.into(), port).into())?;
    Ok(s)
}

#[test]
fn a_unicast_port_another_program_holds_for_sharing_is_reported_and_not_taken() {
    let other: UdpSocket = hold_for_sharing(Ipv4Addr::UNSPECIFIED, 0).unwrap().into();
    let port = other.local_addr().unwrap().port();
    assert!(matches!(bind("127.0.0.1", port), Err(BindError::Taken(_))));
    // The other program still gets what is sent to the port.
    UdpSocket::bind("127.0.0.1:0").unwrap().send_to(b"heartbeat", ("127.0.0.1", port)).unwrap();
    other.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut buf = [0u8; 64];
    let (n, _) = other.recv_from(&mut buf).expect("the holder still hears WSJT-X");
    assert_eq!(&buf[..n], b"heartbeat");
}

#[cfg(unix)]
#[test]
fn a_program_that_starts_later_cannot_take_the_companions_unicast_port() {
    let mine = bind("127.0.0.1", 0).unwrap();
    let port = mine.local_addr().unwrap().port();
    assert!(hold_for_sharing(Ipv4Addr::UNSPECIFIED, port).is_err(), "on every address");
    assert!(hold_for_sharing(Ipv4Addr::LOCALHOST, port).is_err(), "on the same address");
}

#[test]
fn an_address_that_is_not_one_is_refused() {
    assert!(bind("wsjtx.local", 2237).is_err());
}

#[test]
fn only_this_machine_or_the_local_network_is_listened_to() {
    use osn_companion::listener::accepts;
    let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
    // Listening on this machine only: nothing from anywhere else.
    assert!(accepts(ip("127.0.0.1"), ip("127.0.0.1")));
    assert!(!accepts(ip("127.0.0.1"), ip("192.168.1.20")));
    assert!(accepts(ip("::1"), ip("::1")));
    // The operator chose a group or a network address: this machine and the local network.
    for bound in ["224.0.0.1", "0.0.0.0", "192.168.1.10"] {
        assert!(accepts(ip(bound), ip("127.0.0.1")));
        assert!(accepts(ip(bound), ip("192.168.1.20")));
        assert!(accepts(ip(bound), ip("10.0.0.5")));
        assert!(accepts(ip(bound), ip("169.254.3.4")));
        assert!(!accepts(ip(bound), ip("8.8.8.8")), "nothing from the public internet");
    }
    assert!(accepts(ip("ff02::1"), ip("fe80::1")));
    assert!(accepts(ip("ff02::1"), ip("fd00::1")));
    assert!(!accepts(ip("ff02::1"), ip("2001:4860:4860::8888")));
}
