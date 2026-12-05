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
- Only a four-character locator is ever sent.
- No audio or IQ is stored anywhere.

## Data

Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom
Fanning M0LTE.

## Licence

Apache-2.0. See `LICENSE`.
