# Open Spotting Network API, version 0: examples

Worked requests and replies for the public calls, each a file you can send as it is.
The server is at `https://api.openspotting.org`. The public calls are `POST /v0/outcome`,
`POST /v0/check` (the same body and reply as `/v0/outcome`, and nothing is stored),
`POST /v0/station`, `POST /v0/score`, `GET /v0/stats`, `GET /v0/programs` (totals of calls
by program), `GET /health` and `GET /status`. Every `POST` takes a JSON body of at most
64 KiB. The rules for each body are in `../../schema/v0/` as JSON Schema
(draft 2020-12), and `test/public-examples.test.ts` checks these files against the server's
own validation code, so they stay true.

Things to know before you start:

- `Q0TEST` is the callsign for tests. Use it for anything you send by hand; never send
  someone else's callsign. `Q1DX` and `Q2DX` are made-up stations.
- The `t` values here are fixed, so the examples do not change. A real client sends the
  current Unix time in seconds. The server refuses a record more than 7 days old or more
  than 10 minutes in the future, so the outcome examples sent today come back refused with
  `t: more than seven days old`. Change `t` to a recent time to try them.
- Callsigns must be in capitals. Unknown keys are refused, in records, station
  descriptions and score requests alike. A field that may be null may also be left out.
- An error is a status of 400, 413 or 429 with a body of `{"why": "..."}`, except on
  `/v0/outcome`, which reports each refused record (see below). On a 429, wait and send
  again later. On `/v0/outcome` a 429 refuses only the records over a limit; the rest of
  the batch is judged as usual.

## outcome-request.json

A batch of three outcome records from the operator `Q0TEST`: a call to `Q1DX` that ended in
a logged contact, a call to `Q2DX` that got no contact after ten transmissions, and a band
change (`kind: "qsy"`) to 17m after clicking `Q2DX` on a spots list. At most 50 records go
in one batch. `p` and `shown` carry the score the client held at the time and whether the operator
could see it, both null when it held none; while the server shows no scores, every `p` is
null, so `shown` is too. `logged` true requires `ok` true.

```
curl -X POST https://api.openspotting.org/v0/outcome -H 'content-type: application/json' --data @outcome-request.json
```

## outcome-reply.json

The answer: status 200, all three records accepted. A record the server already holds
counts as accepted, so a client that lost the reply can send the batch again safely.

## outcome-refused-request.json

A batch with one good record and two bad ones: the second has a band name over 8 characters,
the third has a key the server does not know (`power`).

```
curl -X POST https://api.openspotting.org/v0/outcome -H 'content-type: application/json' --data @outcome-refused-request.json
```

## outcome-refused-reply.json

The answer, still status 200: the good record is accepted and each bad one is listed by its
position in the batch (`i`, from 0) with the reason. Only the first fault in a record is
reported. Keep the accepted records' place in your queue; drop or fix the refused ones, since
sending them again unchanged gets the same answer.

## station-request.json

The operator describing their station: power in watts, the antenna, and a four-character
locator. Every field but `v` and `call` may be null or left out. The reply is 204 with no
body. Self-declared and unverified.

```
curl -X POST https://api.openspotting.org/v0/station -H 'content-type: application/json' --data @station-request.json
```

## score-request.json

Asks how likely a contact is with `Q1DX` and `Q2DX` on 20m FT8 from EN52. `targets` holds at
most 100 items, each a callsign or `{call, snr}` (see `score-request-snr.json`). `keep: true` says the operator also sends outcome records and agrees
that the server keeps a copy of the reply to check the score against what happened; send
`false` otherwise. Ask about once a minute at most.

```
curl -X POST https://api.openspotting.org/v0/score -H 'content-type: application/json' --data @score-request.json
```

## score-request-snr.json

The same request with the operator's own signal report for `Q1DX`: `{"call": "Q1DX", "snr": -12}`.
`snr` is the report, in whole dB from -40 to 60, of the program's latest decode of that station
on this band and mode, sent only when that decode is at most 300 seconds old. `Q2DX` goes as
a plain callsign, as for a station not decoded. The two forms mix freely; `snr` may be null
or left out. One bad item refuses the whole request. The reply is exactly `score-reply.json`.
With `keep: true` the server keeps each `snr` with its copy of the reply.

## score-reply.json

The answer as the server gives it today: the score is still being learned, so every `p` is
null and every `show` is false. One entry per target, in the request's order. `asOf` is the
server's time when it answered and `ttl` is how many seconds the answer stays good. Never
display a score whose `show` is false, and show the `attribution` text wherever scores are
shown.

## stats-reply.json

`GET /v0/stats` takes no body and no key, and gives network-wide figures for a progress
page: counts only, never a callsign, locator or single record.

- The record and gate figures are as of the end of the previous UTC day: only calls made,
  and records stored, before midnight UTC count, so they change once a day. `byDay` is the
  30 completed days ending yesterday.
- A figure on outcome records broken down by day, band or mode is `0` when there are no
  records and `null` unless at least `floor` operators made it. When that hides only one
  figure in a list, the smallest shown one is hidden too, so the total cannot give the
  first away.
- The totals `calls`, `contacts` and `withScore`, and `firstDay`, are `null` while fewer
  than `floor` operators have sent records; `withScore` is also `null` while one to
  `floor` - 1 operators made the paired calls (`0` when there are none), and
  `gate.calls` while fewer than `floor` operators are counted for the gate.
- `records.operators` is the latest entry of `operatorsByWeek`: the count as of the start
  of the latest Monday, UTC, so it can be up to seven days behind, and `null` below
  `floor`. Each weekly entry is stored once and never changed.
- `records.today` is as of the start of the current UTC hour, rounded to 10; its
  `cumulative` lists each earlier hour's figures since midnight exactly as they were
  served. They are running totals, and the series can fall after a removal.
- A feed band's `senders` and `receivers` are `null` below `floor` stations. The feed
  figures are live; `perMinute` holds only whole minutes, never the one in progress.
  `perHour` gives reports by band for the last 24 whole UTC hours; `null` means the hour
  was not recorded, and `connectedMinutes` says how much of the hour the server was
  connected to the feed.
- The reply is kept for five minutes, so asking more often gets the same figures. A
  section is `null` when the part of the server that keeps it could not answer.
- Known limit: the floor counts operators, not their shares, so a figure from 5 operators
  may still be mostly one operator's.

```
curl https://api.openspotting.org/v0/stats
```

## cases/

When a call counts, as test cases: each file is the events a program sees from WSJT-X or
its own radio, in the order they happen, and exactly the records the program must send.
`crates/osn-outcome/tests/cases.rs` runs every case through the shared rules library. A
program that ports the rules to another language should pass every case too.

- `proves` says in plain words what the case shows. `station` is the operator's callsign,
  locator and `app`, as the program knows them.
- Each event has `t`, in seconds, and `event`. Events are applied in the order listed,
  which is not always the order of `t`: `logged` gives the time the contact ended, which
  may be well before the log entry was written.
- `tx` (`to`, `band`, `mode`, and the `score` held then, if any): the operator transmitted
  to a station. `cq`: the operator called CQ. `decode` (`from`, `snr`, `toMe`, `band`):
  the radio decoded a station. `signOff` (`from`, `band`, `mode`): the station sent the
  operator RR73, RRR or 73. `logged` (`call`, `band`, `mode`): a contact went into the
  log. `bandClick` (`call`, `band`, `mode`, `surface`, `rule`, `score`): the operator
  clicked a station on a list to go to its band. `scoreReply`: a score request was
  answered successfully.
- `tick` asks for the records that are now settled. `expect` is exactly what must be sent
  at that moment, in order of `t`: a call record only if a score reply came in the 180
  seconds before the call.
