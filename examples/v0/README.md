# Open Spotting Network API, version 0: examples

Worked requests and replies for the public calls, each a file you can send as it is.
The server is at `https://api.openspotting.org`. The public calls are `POST /v0/outcome`,
`POST /v0/check` (the same body and reply as `/v0/outcome`, and nothing is stored),
`POST /v0/station`, `POST /v0/score`, `POST /v0/heard`, `GET /v0/stats`, `GET /v0/programs`
(totals of calls by program), `GET /v0/bands/now`, `GET /v0/stations/{call}/card`, `GET /health` and `GET /status`. Every `POST` takes a JSON body of at most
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
- An error is a status of 400, 413, 429 or 503 with a body of `{"why": "..."}`, except on
  `/v0/outcome`, which reports each refused record (see below). On a 429 or 503, wait and send
  again later. On `/v0/outcome` a 429 refuses only the records over a limit; the rest of
  the batch is judged as usual.

## outcome-request.json

A batch of three outcome records from the operator `Q0TEST`: a call to `Q1DX` that ended in
a logged contact, a call to `Q2DX` that got no contact after ten transmissions, and an answer
to `Q1DX` on 17m (`init` is `tail`: that station called first) that ended in a 73 and was not
logged. At most 50 records go in one batch. `p` and `shown` carry the score the client held at the time and
whether the operator could see it, both null when it held none; while the server shows no scores, every `p` is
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
most 250 items, each a callsign or `{call, snr}` (see `score-request-snr.json`). `keep: true` says the operator also sends outcome records and agrees
that the server keeps a copy of the reply, with the `app` sent, to check the score against what happened; send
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
  30 completed days ending yesterday. For the few minutes after midnight UTC while the new
  figures are being counted, the previous day's figures are given; the last entry of
  `byDay` names their day.
- A figure on outcome records broken down by day, band or mode is `0` when there are no
  records and `null` unless at least `floor` operators made it. When that hides only one
  figure in a list, the smallest shown one is hidden too, so the total cannot give the
  first away.
- The totals `calls`, `contacts` and `withScore`, and `firstDay`, are `null` while fewer
  than `floor` operators have sent records; `withScore` is also `null` while one to
  `floor` - 1 operators made the paired calls (`0` when there are none), and
  `gate.calls` while fewer than `floor` operators are counted for the gate.
- `records.operators` is the count as of the last UTC midnight, the same cut as `calls`
  and `contacts`, and `null` below `floor`. `operatorsByWeek` is the count as of the start
  of each Monday, UTC; each weekly entry is stored once and never changed.
- `records.today` is as of the start of the current UTC hour, rounded to 10; its
  `cumulative` lists each earlier hour's figures since midnight exactly as they were
  served. They are running totals, and the series can fall after a removal.
- A feed band's `senders` and `receivers` are `null` below `floor` stations. The feed
  figures are live; `perMinute` holds only whole minutes, never the one in progress.
  `perHour` gives reports by band for the last 24 whole UTC hours; `null` means the hour
  was not recorded, and `connectedMinutes` says how much of the hour the server was
  connected to the feed.
- The reply is kept for five minutes, so asking more often gets the same figures. A
  section is `null` when the part of the server that keeps it could not answer. A section
  is also `null` while its figures are counted again after a removal.
- Known limit: the floor counts operators, not their shares, so a figure from 5 operators
  may still be mostly one operator's.

```
curl https://api.openspotting.org/v0/stats
```

## bands-now-reply.json

`GET /v0/bands/now?field=EN` takes no callsign: which bands are open for FT8 between one
Maidenhead field and every other, each way, and the chance for the next hour. `open` null
means the hour was not measured, `next` null that there is no forecast; neither is "closed".
The reply holds every band, and any parameter but `field` is ignored. The values are made up.
INTEGRATING.md, Task K, explains every field.

```
curl "https://api.openspotting.org/v0/bands/now?field=EN"
```

## card-reply.json, card-band-reply.json and card-provisional-reply.json

`GET /v0/stations/{call}/card`: how strongly one station is heard and how well it hears, by
mode and band, in dB against the middle station of its area. The second file is the reply
with `?band=20m`, one band in full. The third is the card of a station the last daily run did not
see: its `sending` has no ± and is never the `offset` of `GET /v0/reach`. The values are made up. The reply is 200 for any
callsign: `status` says whether there is a card. A null part has its reason in `why` and is
not 0 dB. A band without a full sending figure can have `early`, an early figure with a range of
its own. Show the ±, `pm`, with each figure, and every sentence of `limits`. By hand, ask
only about `Q0TEST`, which has no card and answers `none`. INTEGRATING.md, Task L, explains
every field.

```
curl "https://api.openspotting.org/v0/stations/Q0TEST/card"
```

## heard-request.json

What a receiver decoded, sent with the operator's consent: one batch a minute for one
decoding program (WSJT-X, JTDX or Nexus), band and mode, FT8 and FT4 only. Each slot has its start
`t` (Unix seconds, on the 15 s FT8 or 7.5 s FT4 grid) and either `dec`, every message
decoded in it exactly as printed (an empty list when the program decoded and found
nothing), or `tx: true` when the station was transmitting. A transmitting slot may also say what was
sent, each when the program knows it: `msg`, the message as printed (1 to 40 printable ASCII
characters), `df`, its audio offset in Hz, and `powerW`, the power in watts (0.01 to 2000),
with `powerSrc`; `powerW` and `powerSrc` come together. `df` is the offset from the batch's
dial as the program shows it, as for a decode, not the tone after split or fake-it moved the
radio. `radio` means the power the radio reports as set (for example over CAT), not a measured
output and not counting an external amplifier; `typed` means the power the operator had
entered when the slot was sent; a radio that reports 0 sends no `powerW`. A tune or carrier
transmission is `tx: true` with no `msg` (WSJT-X keeps showing its last message during Tune).
When more than one message went out in the slot, as in Fox mode, leave `msg` and `df` out.
DRAFT (rev 59): `msg` is stored with every locator of six characters or more in it cut to its
first four characters, as the OSN Companion sends it; a word shaped as a locator is
kept whole only when it is your own callsign, or the station your message calls and you decoded
sending in the 600 s before. Cut it the same way before sending, so what you show as sent is what
is kept. The server judges "being worked" only from the decodes it was sent: a callsign shaped as a
locator that your program kept whole for another reason (such as WSJT-X's DX call, as the OSN
Companion does) is cut too.
None of the four is taken on any other slot. Send a slot again only exactly as first sent:
one that differs in any field is stored a second time. A decode may carry `ap: true` (decoded with a-priori information) and `lowq: true`
(WSJT-X's `?` mark); the message is sent without those marks. A slot the program was not
decoding in is left out; an empty slot inferred from a short gap in a file carries
`inf: true`. Each mark is `true` or left out. The locator is four characters.
At most 15 batches in one request; the same limits on age and clock as outcome records.
Limits: 90 requests an hour from one callsign at one address, 300 from one address, 4
bands at once from one callsign at one address. While the server is not collecting it
answers 503: keep the batches and send them later. The records are kept with no time limit,
marked unconfirmed, and no live product uses them. `POST /v0/check` takes the same
batches in its `records` list and stores nothing.

```
curl -X POST https://api.openspotting.org/v0/heard -H 'content-type: application/json' --data @heard-request.json
```

## heard-reply.json

The answer: the same shape as `outcome-reply.json`, by batch. A slot sent again the same in
every field is stored once, so a batch whose reply was lost can be sent again.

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
  clicked a station on a list to go to its band (withdrawn, see below). `scoreReply`: a
  score request was answered successfully.
- `tick` asks for the records that are now settled. `expect` is exactly what must be sent
  at that moment, in order of `t`: a call record only if a score reply came in the 180
  seconds before the call.
- Band-change records (`kind: "qsy"`) were withdrawn on 2026-12-15: no program should start
  sending them, and the server answers one as before and stores it nowhere. The cases still
  hold some because the shared library still makes them. A program that makes none skips
  every `bandClick` event and every `qsy` record in `expect`, and then passes every case.
