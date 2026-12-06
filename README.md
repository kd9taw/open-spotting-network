# Open Spotting Network

An open project testing whether a score can predict if a call to a station will end in a
contact. This repository holds the code of the trial ("phase 0"): a small server, a
library of shared rules, and a companion program for WSJT-X users.

Operator and maintainer: KD9TAW, kd9taw@protonmail.com.

## What is here

| Path | What it is |
| --- | --- |
| `crates/osn-outcome` | What counts as a contact attempt, and the record a client sends. Every client uses this one library so that all of them measure the same thing. No radio, network, file or clock access. |
| `crates/osn-wsjtx` | Reads WSJT-X's UDP messages and feeds the library above. |
| `companion/` | OSN Companion: a desktop program (Rust and Tauri) that sits beside WSJT-X and reports how calls end. It never sends WSJT-X anything and never keys a radio. |
| `src/` | The trial server, a Cloudflare Worker: one connection to the public spot feed, a store of recent spots, the score, and the intake for outcome records. |
| `tools/` | Offline analysis and test helpers. |
| `test/` | The server's tests. |

## For developers of other programs

OSN is open to every program on the same terms. The developer pages are at
<https://openspotting.org/developers>: the API, when a call counts, how to test, and the
per-program totals. Example requests and replies are in `examples/v0/`, JSON Schemas in
`schema/v0/`. The server is at `https://api.openspotting.org`.

If you run this server yourself: it connects to PSK Reporter's feed only when you set
`CLIENT_CONTACT` to your own callsign. Read PSK Reporter's terms first, and never run a
second connection under someone else's name.

## Using the shared rules in another client

```toml
osn-outcome = { git = "https://github.com/kd9taw/open-spotting-network", rev = "<full commit hash>" }
```

## Building

```
npm ci && npx vitest run        # server
cargo test --workspace          # libraries
```

The companion builds from `companion/src-tauri` with the Tauri toolchain.

## Rules the code keeps

- Nothing here transmits. Software listens, computes and prompts; an operator keys the
  radio.
- Location is sent as a four-character locator unless the operator chooses to give six
  characters.
- No audio or IQ is stored anywhere.

## Data

Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom
Fanning M0LTE.

## Licence

The code is Apache-2.0. See `LICENSE`. What OSN publishes (totals and curves) is
CC BY 4.0.
