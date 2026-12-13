//! Records a WSJT-X or JTDX session for the replay test: every UDP datagram the program
//! sends, with the time it arrived, and, at the end, what it appended meanwhile to its
//! ALL.TXT and wsjtx_log.adi. JTDX speaks WSJT-X's UDP protocol and keeps a monthly
//! `yyyyMM_ALL.TXT` beside a wsjtx_log.adi of WSJT-X's layout.
//!
//! It only listens. It has no code that sends anything, to WSJT-X, JTDX or anyone.
//!
//! It never takes or blocks another program's port. On multicast it shares the port, as
//! every listener there does. On a unicast port it binds without sharing, so it stops with
//! a message if any program already holds that port, and the owner picks a free one.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use socket2::{Domain, Protocol, Socket, Type};

const USAGE: &str = "\
wsjtx-capture: records the UDP datagrams WSJT-X or JTDX sends, and the lines it appends to its files.
It only listens. It never sends anything.

  wsjtx-capture --multicast 224.0.0.73 --port 2237 [--interface 192.168.1.20]...
  wsjtx-capture --port 2240

  --multicast GROUP   join the program's multicast group, sharing the port with other listeners
  --port N            the port the program sends to (on unicast: a port no other program holds)
  --interface ADDR    multicast only: the interface to join on, by its IPv4 address; may be
                      given more than once (default: 127.0.0.1 and the system's default)
  --program NAME      wsjtx (default) or jtdx: whose folder to look in
  --wsjtx-dir PATH    the program's folder (default: the usual place on this system)
  --out PATH          a new folder for the capture (default: wsjtx-capture-<unix time>)
  --minutes N         how long to record (default: 45); Enter stops it sooner
";

#[derive(Debug, PartialEq)]
struct Options {
    multicast: Option<Ipv4Addr>,
    port: u16,
    /// The folder name the program keeps its files under: "WSJT-X" or "JTDX".
    program: &'static str,
    interfaces: Vec<Ipv4Addr>,
    wsjtx_dir: Option<PathBuf>,
    out: Option<PathBuf>,
    minutes: u64,
}

fn parse_args(args: &[String]) -> Result<Options, String> {
    let mut o = Options { multicast: None, port: 0, program: "WSJT-X", interfaces: Vec::new(), wsjtx_dir: None, out: None, minutes: 45 };
    let mut it = args.iter();
    while let Some(flag) = it.next() {
        let mut value = || it.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--multicast" => {
                let group: Ipv4Addr = value()?.parse().map_err(|_| "--multicast needs an IPv4 group address".to_string())?;
                if !group.is_multicast() {
                    return Err(format!("{group} is not a multicast address (224.0.0.0 to 239.255.255.255)"));
                }
                o.multicast = Some(group);
            }
            "--port" => o.port = value()?.parse().ok().filter(|p| *p != 0).ok_or("--port needs a number from 1 to 65535")?,
            "--interface" => o.interfaces.push(value()?.parse().map_err(|_| "--interface needs an IPv4 address".to_string())?),
            "--program" => {
                o.program = match value()?.to_ascii_lowercase().as_str() {
                    "wsjtx" | "wsjt-x" => "WSJT-X",
                    "jtdx" => "JTDX",
                    other => return Err(format!("--program is wsjtx or jtdx, not {other}")),
                }
            }
            "--wsjtx-dir" => o.wsjtx_dir = Some(PathBuf::from(value()?)),
            "--out" => o.out = Some(PathBuf::from(value()?)),
            "--minutes" => o.minutes = value()?.parse().ok().filter(|m| *m > 0).ok_or("--minutes needs a whole number above 0")?,
            other => return Err(format!("unknown option {other}")),
        }
    }
    if o.port == 0 {
        return Err("--port is needed".into());
    }
    if o.multicast.is_none() && !o.interfaces.is_empty() {
        return Err("--interface is for multicast only".into());
    }
    Ok(o)
}

/// A unicast port, not shared: if another program holds it, this fails and says so.
fn bind_unicast(port: u16) -> Result<UdpSocket, String> {
    UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)).map_err(|e| {
        if e.kind() == io::ErrorKind::AddrInUse {
            format!("port {port} is held by another program. It is left alone: pick a port no program uses, and set WSJT-X or JTDX to send there too")
        } else {
            format!("cannot listen on port {port}: {e}")
        }
    })
}

/// WSJT-X's multicast group, sharing the port with the other listeners. Gives the
/// interfaces joined on; fails only if none could be.
fn bind_multicast(group: Ipv4Addr, port: u16, interfaces: &[Ipv4Addr]) -> Result<(UdpSocket, Vec<Ipv4Addr>), String> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)).map_err(|e| e.to_string())?;
    socket.set_reuse_address(true).map_err(|e| e.to_string())?;
    // The BSDs, macOS among them, share a multicast port only with this as well.
    #[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
    socket.set_reuse_port(true).map_err(|e| e.to_string())?;
    socket
        .bind(&SocketAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)).into())
        .map_err(|e| format!("cannot share port {port}: {e}. A program holding it without sharing blocks every multicast listener"))?;
    let wanted: Vec<Ipv4Addr> = if interfaces.is_empty() { vec![Ipv4Addr::LOCALHOST, Ipv4Addr::UNSPECIFIED] } else { interfaces.to_vec() };
    let joined: Vec<Ipv4Addr> = wanted.into_iter().filter(|i| socket.join_multicast_v4(&group, i).is_ok()).collect();
    if joined.is_empty() {
        return Err(format!("could not join {group} on any interface"));
    }
    Ok((socket.into(), joined))
}

/// One datagram as a line: arrival in milliseconds since 1970, sender, bytes in hex.
fn datagram_line(unix_ms: u128, from: SocketAddr, bytes: &[u8]) -> String {
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{unix_ms} {from} {hex}\n")
}

/// The files WSJT-X or JTDX appends to, by name, with their sizes now: ALL.TXT, WSJT-X's
/// split `YYYY-MM-ALL.TXT` or `YYYY-ALL.TXT`, JTDX's `yyyyMM_ALL.TXT`, and wsjtx_log.adi.
fn file_sizes(dir: &Path) -> BTreeMap<String, u64> {
    let Ok(entries) = fs::read_dir(dir) else { return BTreeMap::new() };
    entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let ours = name == "ALL.TXT" || name.ends_with("-ALL.TXT") || name.ends_with("_ALL.TXT") || name == "wsjtx_log.adi";
            Some((name, e.metadata().ok().filter(|m| m.is_file())?.len())).filter(|_| ours)
        })
        .collect()
}

/// Copies into `out` what each file gained since `before`: the bytes past its old size,
/// or the whole file if it is new or shrank. Gives a line about each file.
fn copy_slices(dir: &Path, before: &BTreeMap<String, u64>, out: &Path) -> io::Result<Vec<String>> {
    let mut notes = Vec::new();
    for (name, now) in file_sizes(dir) {
        let from = match before.get(&name) {
            Some(&was) if now == was => continue,
            Some(&was) if now > was => was,
            Some(&was) => {
                notes.push(format!("{name}: shrank from {was} to {now} bytes; copied whole"));
                0
            }
            None => {
                notes.push(format!("{name}: new during the capture; copied whole"));
                0
            }
        };
        let mut src = File::open(dir.join(&name))?;
        src.seek(SeekFrom::Start(from))?;
        let mut bytes = Vec::new();
        src.take(now - from).read_to_end(&mut bytes)?;
        fs::write(out.join(&name), &bytes)?;
        notes.push(format!("{name}: bytes {from} to {} copied", from + bytes.len() as u64));
    }
    Ok(notes)
}

/// Where the program keeps its files: Qt's data location for an application named
/// `program` (WSJT-X user guide, section 16.1; JTDX the same, by its name).
fn default_dir(program: &str) -> Option<PathBuf> {
    let env = |k| std::env::var_os(k).map(PathBuf::from);
    if cfg!(windows) {
        env("LOCALAPPDATA").map(|d| d.join(program))
    } else if cfg!(target_os = "macos") {
        env("HOME").map(|d| d.join("Library/Application Support").join(program))
    } else {
        env("HOME").map(|d| d.join(".local/share").join(program))
    }
}

fn unix_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn run(o: Options) -> Result<(), String> {
    let program = o.program;
    let dir = o.wsjtx_dir.clone().or_else(|| default_dir(program)).ok_or(format!("cannot tell where {program}'s folder is: give --wsjtx-dir"))?;
    let before = file_sizes(&dir);
    if !before.keys().any(|n| n.ends_with("ALL.TXT")) {
        eprintln!("note: no ALL.TXT in {}. Only the datagrams will be recorded. Give --wsjtx-dir if {program} keeps its files elsewhere.", dir.display());
    }
    let (socket, listening) = match o.multicast {
        Some(group) => {
            let (s, joined) = bind_multicast(group, o.port, &o.interfaces)?;
            let on: Vec<String> = joined.iter().map(|i| if i.is_unspecified() { "the default interface".into() } else { i.to_string() }).collect();
            (s, format!("multicast group {group} port {} (joined on {})", o.port, on.join(", ")))
        }
        None => (bind_unicast(o.port)?, format!("port {} (not shared)", o.port)),
    };
    let out = o.out.clone().unwrap_or_else(|| PathBuf::from(format!("wsjtx-capture-{}", unix_ms() / 1000)));
    fs::create_dir(&out).map_err(|e| format!("cannot make a new folder {}: {e}", out.display()))?;
    let mut datagrams = BufWriter::new(File::create(out.join("datagrams.txt")).map_err(|e| e.to_string())?);
    socket.set_read_timeout(Some(Duration::from_secs(1))).map_err(|e| e.to_string())?;

    let stop = Arc::new(AtomicBool::new(false));
    let on_enter = stop.clone();
    std::thread::spawn(move || {
        let _ = io::stdin().read_line(&mut String::new());
        on_enter.store(true, Ordering::Relaxed);
    });
    let started_ms = unix_ms();
    let started = Instant::now();
    let deadline = started + Duration::from_secs(o.minutes * 60);
    println!("Listening on {listening}, for {} min. Press Enter to stop sooner.", o.minutes);
    println!("{program}'s folder: {}", dir.display());
    println!("Writing to {}", out.display());
    let mut count = 0u64;
    let mut warned = false;
    let mut buf = [0u8; 65_536];
    while Instant::now() < deadline && !stop.load(Ordering::Relaxed) {
        match socket.recv_from(&mut buf) {
            Ok((n, from)) => {
                datagrams.write_all(datagram_line(unix_ms(), from, &buf[..n]).as_bytes()).map_err(|e| e.to_string())?;
                datagrams.flush().map_err(|e| e.to_string())?;
                count += 1;
            }
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted) => {}
            Err(e) => return Err(format!("listening stopped: {e}")),
        }
        if count == 0 && !warned && started.elapsed() > Duration::from_secs(30) {
            println!("Nothing has arrived in 30 seconds. Is {program} running, and sending to {listening}?");
            warned = true;
        }
    }
    let ended_ms = unix_ms();
    let notes = copy_slices(&dir, &before, &out).map_err(|e| format!("copying {program}'s files: {e}"))?;
    let mut summary = format!(
        "wsjtx-capture {}\nprogram {program}\nlistened on {listening}\nfolder {}\nstarted {started_ms} ms since 1970\nended {ended_ms} ms since 1970\ndatagrams {count}\n",
        env!("CARGO_PKG_VERSION"),
        dir.display()
    );
    for note in &notes {
        summary.push_str(note);
        summary.push('\n');
    }
    fs::write(out.join("capture.txt"), &summary).map_err(|e| e.to_string())?;
    print!("Done.\n{summary}");
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|a| a == "--help" || a == "-h") {
        print!("{USAGE}");
        return;
    }
    let result = parse_args(&args).and_then(run);
    if let Err(why) = result {
        eprintln!("wsjtx-capture: {why}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn reads_the_two_ways_to_listen() {
        let o = parse_args(&args("--multicast 224.0.0.73 --port 2237 --interface 192.168.1.20 --minutes 5")).unwrap();
        assert_eq!((o.multicast, o.port, o.interfaces, o.minutes), (Some(Ipv4Addr::new(224, 0, 0, 73)), 2237, vec![Ipv4Addr::new(192, 168, 1, 20)], 5));
        let o = parse_args(&args("--port 2240 --out here --wsjtx-dir there")).unwrap();
        assert_eq!((o.multicast, o.port, o.minutes, o.program), (None, 2240, 45, "WSJT-X"));
        assert_eq!(parse_args(&args("--port 2237 --program JTDX")).unwrap().program, "JTDX");
        assert_eq!((o.out, o.wsjtx_dir), (Some(PathBuf::from("here")), Some(PathBuf::from("there"))));
    }

    #[test]
    fn refuses_what_it_cannot_use() {
        for bad in [
            "",
            "--multicast 224.0.0.73",
            "--port 0",
            "--port 70000",
            "--multicast 192.168.1.1 --port 2237",
            "--port 2240 --interface 127.0.0.1",
            "--port 2240 --minutes 0",
            "--port",
            "--port 2240 --send",
            "--port 2240 --program mshv",
        ] {
            assert!(parse_args(&args(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_unicast_port_another_program_holds_is_left_alone() {
        let holder = UdpSocket::bind("0.0.0.0:0").unwrap();
        let port = holder.local_addr().unwrap().port();
        let why = bind_unicast(port).unwrap_err();
        assert!(why.contains("held by another program"), "{why}");
        // The holder still gets what is sent to it.
        let sender = UdpSocket::bind("127.0.0.1:0").unwrap();
        sender.send_to(b"still mine", ("127.0.0.1", port)).unwrap();
        holder.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut buf = [0u8; 32];
        let (n, _) = holder.recv_from(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"still mine");
    }

    #[test]
    fn a_free_unicast_port_is_taken() {
        let port = UdpSocket::bind("0.0.0.0:0").unwrap().local_addr().unwrap().port();
        assert!(bind_unicast(port).is_ok());
    }

    #[test]
    fn a_multicast_port_is_shared_with_a_listener_already_there() {
        let other = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP)).unwrap();
        other.set_reuse_address(true).unwrap();
        other.bind(&SocketAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)).into()).unwrap();
        let port = other.local_addr().unwrap().as_socket().unwrap().port();
        let joined = bind_multicast(Ipv4Addr::new(224, 0, 0, 73), port, &[Ipv4Addr::UNSPECIFIED]);
        assert!(joined.is_ok(), "{:?}", joined.err());
    }

    #[test]
    fn writes_a_datagram_as_one_line() {
        let from: SocketAddr = "127.0.0.1:55000".parse().unwrap();
        assert_eq!(datagram_line(1_796_826_645_123, from, &[0xad, 0xbc, 0x01]), "1796826645123 127.0.0.1:55000 adbc01\n");
    }

    #[test]
    fn copies_only_what_was_appended_and_a_new_month_file_whole() {
        let root = std::env::temp_dir().join(format!("wsjtx-capture-test-{}", std::process::id()));
        let (dir, out) = (root.join("wsjtx"), root.join("out"));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&out).unwrap();
        fs::write(dir.join("ALL.TXT"), "old line\n").unwrap();
        fs::write(dir.join("wsjtx_log.adi"), "header <eoh>\n").unwrap();
        fs::write(dir.join("WSJT-X.ini"), "[Configuration]\n").unwrap();
        let before = file_sizes(&dir);
        assert_eq!(before.keys().collect::<Vec<_>>(), ["ALL.TXT", "wsjtx_log.adi"]);
        fs::OpenOptions::new().append(true).open(dir.join("ALL.TXT")).unwrap().write_all(b"new line\n").unwrap();
        fs::write(dir.join("2026-12-ALL.TXT"), "month line\n").unwrap();
        fs::write(dir.join("202612_ALL.TXT"), "jtdx line\n").unwrap();
        let notes = copy_slices(&dir, &before, &out).unwrap();
        assert_eq!(fs::read_to_string(out.join("ALL.TXT")).unwrap(), "new line\n");
        assert_eq!(fs::read_to_string(out.join("2026-12-ALL.TXT")).unwrap(), "month line\n");
        assert_eq!(fs::read_to_string(out.join("202612_ALL.TXT")).unwrap(), "jtdx line\n");
        assert!(!out.join("wsjtx_log.adi").exists(), "unchanged, so not copied");
        assert!(!out.join("WSJT-X.ini").exists());
        assert!(notes.iter().any(|n| n.contains("new during the capture")), "{notes:?}");
        fs::remove_dir_all(&root).unwrap();
    }
}
