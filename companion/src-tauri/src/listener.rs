//! The UDP socket WSJT-X's messages arrive on. It is only ever read from.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use socket2::{Domain, Protocol, Socket, Type};

use crate::core::Core;

/// Seconds since 1970.
pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Opens the socket. If `addr` is a multicast group the group is joined, so that several
/// programs can each receive what WSJT-X sends. The address may be reused where the
/// system allows it.
pub fn bind(addr: &str, port: u16) -> io::Result<UdpSocket> {
    let ip: IpAddr = addr.parse().map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, format!("{addr} is not an IP address")))?;
    let socket = Socket::new(Domain::for_address(SocketAddr::new(ip, port)), Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    // macOS shares a multicast port only if this is set as well.
    #[cfg(target_vendor = "apple")]
    socket.set_reuse_port(true)?;
    if ip.is_multicast() {
        // Unix delivers only the group's traffic to a socket bound to the group. Windows
        // cannot bind to a group, so there the socket takes the port on every address.
        let local = match ip {
            _ if cfg!(unix) => ip,
            IpAddr::V4(_) => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            IpAddr::V6(_) => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        };
        socket.bind(&SocketAddr::new(local, port).into())?;
        match ip {
            IpAddr::V4(group) => {
                socket.join_multicast_v4(&group, &Ipv4Addr::UNSPECIFIED)?;
                // WSJT-X on the same machine may be sending on the loopback interface.
                let _ = socket.join_multicast_v4(&group, &Ipv4Addr::LOCALHOST);
            }
            IpAddr::V6(group) => socket.join_multicast_v6(&group, 0)?,
        }
    } else {
        socket.bind(&SocketAddr::new(ip, port).into())?;
    }
    Ok(socket.into())
}

/// Whether a datagram from `source` is listened to by a socket bound to `bound`. Anyone
/// who can reach the port could otherwise feed the program made-up contacts. Bound to
/// this machine, only this machine counts. Bound to a group or a network address, which
/// the operator chose so that WSJT-X elsewhere on the network is heard, this machine and
/// the local network count, and the public internet never does.
pub fn accepts(bound: IpAddr, source: IpAddr) -> bool {
    if source.is_loopback() {
        return true;
    }
    if bound.is_loopback() {
        return false;
    }
    match source {
        IpAddr::V4(a) => a.is_private() || a.is_link_local(),
        // Unique local (fc00::/7) and link-local (fe80::/10).
        IpAddr::V6(a) => (a.segments()[0] & 0xfe00) == 0xfc00 || (a.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// Reads datagrams into the core and lets it settle records every `tick_every`, until
/// `stop` is set.
pub fn listen(core: &Mutex<Core>, socket: &UdpSocket, tick_every: Duration, stop: &AtomicBool) {
    let _ = socket.set_read_timeout(Some(tick_every.min(Duration::from_millis(250))));
    let mut buf = vec![0u8; 65_535];
    let mut last_tick = Instant::now();
    let bound = socket.local_addr().map(|a| a.ip()).unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
    while !stop.load(Ordering::Relaxed) {
        match socket.recv_from(&mut buf) {
            Ok((n, from)) if accepts(bound, from.ip()) => core.lock().unwrap().datagram(now(), &buf[..n]),
            Ok(_) => {}
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
        if last_tick.elapsed() >= tick_every {
            last_tick = Instant::now();
            core.lock().unwrap().tick(now());
        }
    }
}
