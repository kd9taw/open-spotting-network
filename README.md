<p align="center">
  <a href="https://openspotting.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/osn-primary-horizontal-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/osn-primary-horizontal.svg">
      <img src=".github/assets/osn-primary-horizontal-dark.svg" alt="OSN, the Open Spotting Network" width="520">
    </picture>
  </a>
</p>

<h1 align="center">Measured answers for your station</h1>

<p align="center">An open network for ham radio spotting.</p>

<p align="center">
  <a href="https://github.com/kd9taw/open-spotting-network/actions/workflows/ci.yml"><img src="https://github.com/kd9taw/open-spotting-network/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/kd9taw/open-spotting-network/releases/latest"><img src="https://img.shields.io/github/v/release/kd9taw/open-spotting-network?label=release" alt="Latest OSN Companion release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/code-Apache--2.0-blue" alt="Code licence: Apache-2.0"></a>
  <a href="https://openspotting.org/how-it-works"><img src="https://img.shields.io/badge/status-phase%200%20trial-lightgrey" alt="Status: phase 0 trial"></a>
</p>

<p align="center">
  <a href="https://openspotting.org"><b>Website</b></a> ·
  <a href="https://openspotting.org/download"><b>Download</b></a> ·
  <a href="https://openspotting.org/how-it-works"><b>How it works</b></a> ·
  <a href="https://openspotting.org/your-data"><b>Your data</b></a> ·
  <a href="https://openspotting.org/developers"><b>Developers</b></a>
</p>

---

Which bands are open from your area. Which DX is likely to be heard there in the next
hour. Where your own signal is likely to be heard. How your station compares with the
stations around it.

All of it is worked out from real reception reports, more than 30 million a day. The Open
Spotting Network (OSN) keeps them as an open, long-term record of how ham signals travel,
and with the operator's consent adds what no spot holds: what the radio decoded, whom the
operator called, and whether a contact followed.

This repository holds the code: the server, a library of shared rules, and a companion
program for WSJT-X users.

## What you can use today

Four sets of figures, made from public FT8 and FT4 reception reports. See them at
<https://openspotting.org>, or read them as JSON, with no key:

- **Band openings**: which bands are open for FT8 between your area and the others, and the
  chance for the next hour. `GET /v0/bands/now?field=EN`
- **Who will hear me**: the areas where a receiver is likely to report your FT8 signal in
  the next hour. `GET /v0/reach?square=EN52&band=20m`
- **DXCC next hour**: the DXCC entities heard in your area, and the chance for the next
  hour. `GET /v0/dxcc/next?field=EN`
- **Station report cards**: how strongly a station is heard and how well it hears, against
  the middle station of its area. `GET /v0/stations/{call}/card`

To build them into a program: [`INTEGRATING.md`](INTEGRATING.md), Tasks H to L. Terms of
use: <https://openspotting.org/terms>.

## How it works

1. **Who hears whom.** Stations already share what they hear. OSN reads those public
   reception reports from one public live feed.
2. **How calls ended.** Each time an operator who takes part calls a station at least
   twice, one record says whether a contact followed. Calls that failed are kept too.
3. **A score for each station.** A shared model compares the two and works out, for each
   station you are decoding, the chance from 0 to 100 that a call to it ends in a contact.
4. **A test before anyone relies on it.** The score has to beat what your own decode
   strength already tells you, on real calls, against a pass mark written down before any
   call that counts is made.

The full account, pass mark included: [How it works](https://openspotting.org/how-it-works).

## Where the trial stands

As of 9 December 2026:

- **The trial** is running, and open to everyone.
- **The score.** Version 1 did not pass its test, on calls made from 13 to 25 December
  2026 (UTC): its two forms were 6.4% and 6.7% better than the stronger baseline, and at
  least 8% was needed before the public test described next. Scores stay hidden while a new
  version learns from more calls. Every station shows
  a dash.
- **The test** needs at least 3,000 calls from at least 150 operators, over at least 7
  days, and the score must beat the baseline by at least 6%.
- **Programs.** The OSN Companion, beside WSJT-X, on Windows and Linux (no macOS version
  for now), and Nexus from version 1.26.
- **Limits.** The score is worked out for FT8 only, on nine bands from 160 to 10 metres.
  Call records are also taken for FT4.
- **Every result** is published on the site, passes and failures alike.

The live figures are on the [Network page](https://openspotting.org/network).

## Take part

Get the [OSN Companion](https://openspotting.org/download) and run it beside WSJT-X, then
operate as you always do. A station you call twice or more makes one record, whether or
not it answers.

- It reads the files WSJT-X or JTDX writes on your computer, and listens to it on the network
  if you set that up. It never sends it anything, never changes its files, never takes another
  program's port and never keys your radio.
- It sends nothing until you answer its first screen. After that, each record goes to the
  server with your callsign on it.
- No audio and no logbook are sent, and you can stop at any time.

What is sent, what is published, and how to have your records removed:
[Your data](https://openspotting.org/your-data).

If you use another program, ask its author to support OSN. Any program may send records
and show scores, on the same terms as every other.

## What is here

| Path | What it is |
| --- | --- |
| `crates/osn-outcome` | What counts as a contact attempt, and the record a client sends. Every client uses this one library so that all of them measure the same thing. No radio, network, file or clock access. |
| `crates/osn-wsjtx` | Reads WSJT-X's and JTDX's files and UDP messages and feeds the library above. |
| `companion/` | OSN Companion: a desktop program (Rust and Tauri) that sits beside WSJT-X or JTDX and reports how calls end. It never sends them anything, never takes another program's port and never keys a radio. |
| `src/` | The trial server, a Cloudflare Worker: one connection to the public spot feed, a store of recent spots, the score, and the intake for outcome records. |
| `tools/` | Offline analysis and test helpers. |
| `test/` | The server's tests. |
| `schema/v0/`, `examples/v0/` | JSON Schemas for every request and reply, with example requests and replies. `examples/v0/cases/` holds the cases that decide when a call counts. |
| `INTEGRATING.md` | The whole integration as tasks, written so that an AI coding agent can add OSN to an existing program and you can check what it built. |
| `api-changes.json` | The record of changes to the API. |
| `fingerprints/` | The server's hourly fingerprints, appended here by the Fingerprints workflow after it checks that each hour links to the one before. Hashes only. |

## For developers of other programs

OSN is open to every program on the same terms. It takes three calls, JSON over HTTPS,
with no key and no sign-up, and nothing asks your program to transmit.

```
curl https://api.openspotting.org/health
```

It replies `{"ok":true}`. From there:

- The developer pages are at <https://openspotting.org/developers>: the API, when a call
  counts, how to test, and the per-program totals. They start with a ten-minute
  walk-through.
- [`INTEGRATING.md`](INTEGRATING.md) is the same integration as one file you can hand to
  an AI coding agent.
- Example requests and replies are in `examples/v0/`, JSON Schemas in `schema/v0/`.
- The server is at `https://api.openspotting.org`.
- Test as `Q0TEST`, the callsign for tests. Never send someone else's callsign.
- The trial promises no notice period for changes: read `api-changes.json`, and note the
  rev you built against.

If you run this server yourself: it connects to PSK Reporter's feed only when you set
`CLIENT_CONTACT` to your own callsign. Read PSK Reporter's terms first, and never run a
second connection under someone else's name.

### Using the shared rules in another client

```toml
osn-outcome = { git = "https://github.com/kd9taw/open-spotting-network", rev = "<full commit hash>" }
```

A program in another language must pass every case in `examples/v0/cases/`.

### Building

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

## Problems, ideas and changes

A record that does not match what happened on the air is the most useful thing you can
report. Open an [issue](https://github.com/kd9taw/open-spotting-network/issues), or write
to hello@openspotting.org. How changes get in is in
[CONTRIBUTING.md](.github/CONTRIBUTING.md); a security problem goes by email, as
[SECURITY.md](.github/SECURITY.md) says.

## Thanks

The spotting networks and DX clusters hams already use are what tell them today that a
station is on the air. OSN builds on that work and replaces none of it.

Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom
Fanning M0LTE.

## Licence

The code is Apache-2.0. See `LICENSE`. `LICENSE` covers the code, not the data the API
serves. In the monthly open dataset (<https://openspotting.org/data>) each file names its
licence: CC BY 4.0 for OSN's own tables, public domain for NOAA's space weather. The live API, station report cards included,
is covered by its [terms of use](https://openspotting.org/terms), not by a data licence.

An independent open project, started by KD9TAW, who operates and maintains it:
hello@openspotting.org.
