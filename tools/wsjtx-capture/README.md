# wsjtx-capture

Records one WSJT-X or JTDX session for the replay test (the WSJT-X sources proposal,
section 3):

- every UDP datagram the program sends, with the time it arrived (`datagrams.txt`: one line
  each, milliseconds since 1970, the sender, the bytes in hex);
- at the end, only what the program appended meanwhile to `ALL.TXT` (or WSJT-X's split
  `YYYY-MM-ALL.TXT`, or JTDX's monthly `yyyyMM_ALL.TXT`) and `wsjtx_log.adi`;
- `capture.txt`: when it ran, how it listened, what it copied.

It only listens. It sends nothing to WSJT-X or anyone. On multicast it shares the port with
the other listeners. On a unicast port it does not share, so it stops with a message if
another program holds that port, and that program carries on undisturbed.

The capture holds real callsigns. Keep it out of the repository (`tasks/` is ignored); the
committed fixture is a copy with made-up callsigns.

## Build (in WSL, for Windows)

```
cd tools/wsjtx-capture
cargo build --release --target x86_64-pc-windows-gnu
```

Copy `target/x86_64-pc-windows-gnu/release/wsjtx-capture.exe` to the Windows computer that
runs WSJT-X. Built for this computer instead: `cargo build --release`.

## Run beside WSJT-X, with multicast on, for 45 minutes

1. In WSJT-X: File > Settings > Reporting > UDP Server: `224.0.0.73`, port `2237`, and under
   Outgoing interfaces tick the loopback interface. If WSJT-X already sends to multicast,
   change nothing. If it sends to `127.0.0.1`, any program listening there (GridTracker,
   JTAlert) must be switched to the same multicast group, or it stops hearing WSJT-X.
2. In a Command Prompt:

   ```
   wsjtx-capture.exe --multicast 224.0.0.73 --port 2237 --out C:\osn-capture-1
   ```

   It records for 45 minutes (`--minutes N` to change), or until you press Enter. Windows
   may ask whether to let it on the network; private networks are enough.
3. Operate: calls that work and calls that fail, an answer to your CQ, a tail-ender, a
   logged contact, an RR73 left unlogged, a band change, some FT4.
4. When it ends, the folder holds `datagrams.txt`, the slices of `ALL.TXT` and
   `wsjtx_log.adi`, and `capture.txt`.

If nothing has arrived after 30 seconds it says so: check WSJT-X's UDP Server settings. If
WSJT-X joins on another interface, add `--interface` with that interface's IPv4 address
(more than once for several). WSJT-X's folder is found by itself
(`%LOCALAPPDATA%\WSJT-X`); for `--rig-name` instances give `--wsjtx-dir`.

Without multicast, `--port N` listens on a unicast port only if no program holds it, so it
needs WSJT-X sending to a port nothing else uses.

## JTDX

JTDX sends the same UDP messages and keeps its files in its own folder
(`%LOCALAPPDATA%\JTDX`). In JTDX: Settings > Reporting > UDP Server `224.0.0.73`, port
`2237`. Then:

```
wsjtx-capture.exe --program jtdx --multicast 224.0.0.73 --port 2237 --out C:\osn-capture-jtdx-1
```

JTDX 2.2.159 has no Outgoing interfaces setting: it sends to the group on the system's
default interface, which the capture joins unless `--interface` is given.

Leave JTDX's Settings > Reporting > Recording to ALL.TXT > "decoded messages" ticked (its
default). Unticked, JTDX writes only the decodes that hold your callsign. Its
transmissions are always written.
