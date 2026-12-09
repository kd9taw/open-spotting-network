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

/// Why the socket could not be opened.
#[derive(Clone, Debug, PartialEq)]
pub enum BindError {
    /// Another program holds the port: named where the system says which.
    Taken(Option<String>),
    /// Anything else, in the system's words.
    Failed(String),
}

/// Opens the socket. If `addr` is a multicast group the group is joined and the port
/// shared, so that every program on the group receives what WSJT-X sends and nothing is
/// taken from any of them. Any other address is one the operator chose for this program
/// alone, such as another program's forward port. It is not shared: when two programs
/// share a unicast port, the one that bound last gets every datagram and the other hears
/// nothing, with no error. So a port another program holds is not taken but reported, and
/// no program starting later can silently take this one.
pub fn bind(addr: &str, port: u16) -> Result<UdpSocket, BindError> {
    let ip: IpAddr = addr.parse().map_err(|_| BindError::Failed(format!("{addr} is not an IP address")))?;
    open(ip, port).map_err(|e| match e.kind() {
        io::ErrorKind::AddrInUse => BindError::Taken(holder(port)),
        // Windows refuses some binds beside a holder with "access denied".
        io::ErrorKind::PermissionDenied if cfg!(windows) => BindError::Taken(holder(port)),
        _ => BindError::Failed(e.to_string()),
    })
}

fn open(ip: IpAddr, port: u16) -> io::Result<UdpSocket> {
    let socket = Socket::new(Domain::for_address(SocketAddr::new(ip, port)), Type::DGRAM, Some(Protocol::UDP))?;
    if ip.is_multicast() {
        // On a group every program that joined it gets each datagram, so the port is shared.
        socket.set_reuse_address(true)?;
        // macOS shares a multicast port only if this is set as well.
        #[cfg(target_vendor = "apple")]
        socket.set_reuse_port(true)?;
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
        // Without SO_REUSEADDR, Linux and macOS refuse this bind while another program
        // holds the port, and refuse that program's bind while this one holds it. Windows
        // refuses a later SO_REUSEADDR bind beside it too, but may let this one through
        // beside a holder, so the port is checked first.
        #[cfg(windows)]
        windows::check_free(ip, port)?;
        socket.bind(&SocketAddr::new(ip, port).into())?;
    }
    Ok(socket.into())
}

/// The name of the program holding UDP `port`, where the system says.
#[cfg(not(windows))]
fn holder(_port: u16) -> Option<String> {
    None
}

#[cfg(windows)]
use windows::holder;

#[cfg(windows)]
mod windows {
    use std::io;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
    use std::path::Path;

    use socket2::{Domain, Protocol, Socket, Type};
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedUdpTable, MIB_UDPROW_OWNER_PID, MIB_UDPTABLE_OWNER_PID, UDP_TABLE_OWNER_PID};
    use windows_sys::Win32::Networking::WinSock::AF_INET;
    use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

    /// Whether another program holds `port`: a bind with no options is tried on the
    /// address and on every address (and on this machine's own address when listening on
    /// every address, as those two binds can coexist). If any fails, it does.
    pub fn check_free(ip: IpAddr, port: u16) -> io::Result<()> {
        if port == 0 {
            return Ok(());
        }
        let (any, here) = match ip {
            IpAddr::V4(_) => (IpAddr::V4(Ipv4Addr::UNSPECIFIED), IpAddr::V4(Ipv4Addr::LOCALHOST)),
            IpAddr::V6(_) => (IpAddr::V6(Ipv6Addr::UNSPECIFIED), IpAddr::V6(Ipv6Addr::LOCALHOST)),
        };
        for probe in [ip, if ip == any { here } else { any }] {
            let addr = SocketAddr::new(probe, port);
            // Dropped at once: it only asks whether the port is free.
            Socket::new(Domain::for_address(addr), Type::DGRAM, Some(Protocol::UDP))?.bind(&addr.into())?;
        }
        Ok(())
    }

    /// The name of the program holding IPv4 UDP `port`, from the system's table of UDP
    /// ports and their processes. The file name of its program, without ".exe".
    pub fn holder(port: u16) -> Option<String> {
        let me = std::process::id();
        udp_table()?.iter().filter(|row| u16::from_be(row.dwLocalPort as u16) == port && row.dwOwningPid != me).find_map(|row| image_name(row.dwOwningPid))
    }

    fn udp_table() -> Option<Vec<MIB_UDPROW_OWNER_PID>> {
        let mut size = 0u32;
        // The table can grow between asking its size and reading it.
        for _ in 0..3 {
            let mut buf = vec![0u32; (size as usize).div_ceil(4).max(1)];
            let mut len = (buf.len() * 4) as u32;
            // SAFETY: `buf` holds `len` bytes, aligned for the table's u32 fields.
            let r = unsafe { GetExtendedUdpTable(buf.as_mut_ptr().cast(), &mut len, 0, AF_INET as u32, UDP_TABLE_OWNER_PID, 0) };
            if r == ERROR_INSUFFICIENT_BUFFER {
                size = len;
                continue;
            }
            if r != NO_ERROR {
                return None;
            }
            let table = buf.as_ptr().cast::<MIB_UDPTABLE_OWNER_PID>();
            // SAFETY: the call filled `buf` with a table: a count, then that many rows.
            let n = unsafe { (*table).dwNumEntries } as usize;
            let row = size_of::<MIB_UDPROW_OWNER_PID>();
            if 4 + n * row > buf.len() * 4 {
                return None;
            }
            // SAFETY: the rows follow the count, all within `buf` (checked above).
            let rows = unsafe { std::slice::from_raw_parts(std::ptr::addr_of!((*table).table).cast::<MIB_UDPROW_OWNER_PID>(), n) };
            return Some(rows.to_vec());
        }
        None
    }

    fn image_name(pid: u32) -> Option<String> {
        // SAFETY: plain calls; the handle is closed before returning.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let mut name = [0u16; 1024];
            let mut len = name.len() as u32;
            let ok = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, name.as_mut_ptr(), &mut len);
            CloseHandle(process);
            if ok == 0 {
                return None;
            }
            let path = String::from_utf16_lossy(&name[..len as usize]);
            Path::new(&path).file_stem().map(|s| s.to_string_lossy().into_owned())
        }
    }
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

/// With no socket to read, still lets the core settle records every `tick_every`, until
/// `stop` is set.
pub fn idle(core: &Mutex<Core>, tick_every: Duration, stop: &AtomicBool) {
    let mut last_tick = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        std::thread::sleep(tick_every.min(Duration::from_millis(250)));
        if last_tick.elapsed() >= tick_every {
            last_tick = Instant::now();
            core.lock().unwrap().tick(now());
        }
    }
}
