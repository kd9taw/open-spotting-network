# Adding the Open Spotting Network to your program

## For the developer

This file is an integration guide for the Open Spotting Network (OSN). It is written so that an AI
coding agent can add OSN support to an existing amateur radio program, and so that you can check
what it built.

- Give the agent this whole file, not a part of it. Section 1 holds the rules it must not break.
  Section 3 is the list you check the result against.
- It describes version 0 of the public API as of 2026-12-31 (rev 77 of `api-changes.json`, the
  record of changes). OSN is in a trial and no notice period is promised: a change may take effect
  on the day the server is deployed. Note the rev you built against and read the entries after it.
- It is a practical guide, not a standard. Where it and the server disagree, the server is right.
  The server's rules are in `src/intake.ts` in the public repository.
- Using the API means accepting its terms of use: <https://openspotting.org/terms>.
- Questions: hello@openspotting.org.

The rest of this file is addressed to the agent doing the work.

## Only showing figures? Start here

A program or page can show OSN's figures without sending any record or asking for any score. Each
figure is one `GET`, answered in JSON, with no key and no sign-up. Try them:

```
curl "https://api.openspotting.org/v0/bands/now?field=EN"
curl "https://api.openspotting.org/v0/reach?square=EN52&band=20m"
curl "https://api.openspotting.org/v0/dxcc/next?field=EN&band=20m"
curl "https://api.openspotting.org/v0/dxcc/heard?field=EN&band=20m"
curl "https://api.openspotting.org/v0/stations/Q0TEST/card"
```

In that order: which bands are open to where (Task K), where the operator is likely to be heard
(Task H), the DXCC entities likely heard in the next hour (Task I), the ones heard in the last
minutes (Task J), and a station's report card (Task L). `Q0TEST` has no card, so the last one answers
`"status":"none"`. You need only these parts of this file:

- "Tasks H to L. Figures to show: what holds for all of them", and the tasks you build;
- rules 1 to 3, 7, 9, 10 and 12 of section 1;
- the name and version of Task A, and points 3 to 6 of what Task F tells the operator;
- items 1 to 4 and 25 to 28 of the checklist in section 3.

Skip the rest: it is about scores and records.

## What you are building

OSN learns a score: the chance that a call to a station ends in a contact. A program that takes part
does three things, all as JSON over HTTPS to `https://api.openspotting.org`. There is no key, no
sign-up and no authentication header.

1. It asks for scores about once a minute for the stations the radio is decoding.
2. It reports how each call ended: one record for each station the operator called at least twice.
3. If the operator wants, it describes the station: power, antenna, locator.

A fourth, optional: sending what the radio decodes, `POST /v0/heard` (rev 37 of `api-changes.json`).
Since rev 54 a transmitting slot may also carry what was sent (`msg`), its audio offset (`df`) and the
power (`powerW` with `powerSrc`), each left out when not known; `examples/v0/README.md` gives the rules.
DRAFT (rev 59): the server stores `msg` with any locator of six characters or more in it cut to four,
by the OSN Companion's rule; cut it the same way before sending. A callsign shaped as a locator is
kept whole only when the server saw it as your own or as the station you called and decoded sending
in the 600 s before; one the sender kept whole for another reason (such as WSJT-X's DX call) is cut.

It may also show figures, each from one `GET` request: where the operator is likely to be heard
(Task H), which DXCC entities are likely heard in the next hour (Task I), which were heard in the
operator's field in the last 25 minutes (Task J), which bands are open between that field and the
others (Task K), and a station's report card (Task L).

Records are made for FT8 and FT4 only. The program listens and reports. It never transmits for OSN.

## 1. Rules you must not break

1. **Never transmit.** The code you add MUST NOT key a radio, start or queue a transmission, or
   change what the program transmits. A score is information for the operator. It MUST NOT trigger a
   call or choose which station is answered.
2. **Nothing is sent before the operator has seen what is sent.** The program MUST NOT make any
   request to the server (no score request, no record, no station description) until one of these
   has happened: the operator turned OSN on in the program's settings, on a screen that says what is
   sent; or the operator was shown a screen that says what is sent and chose to carry on. Whether
   the switches start on or off is your program's decision. Either way the operator sees what is
   sent first and can refuse on that screen. Task F lists what the screen must say. For reference:
   the OSN Companion starts with its switches on, opens on a screen that states what is sent, with
   the buttons "Carry on" and "Stop sending", and sends nothing until one is pressed.
3. **A switch stops it.** The operator MUST be able to turn sending off at any time. With OSN off,
   the program sends nothing to OSN and stores no records for later.
4. **`call` is the operator's own callsign.** It MUST be the callsign of the operator at the radio,
   as set in the program. The program MUST NOT send any other person's callsign as `call`, and MUST
   NOT make up records.
5. **Location is a four-character locator.** Records and score requests MUST carry four characters
   (such as `EN52`). A six-character locator MAY be sent only in the station description, and only
   when the operator typed one for that purpose. Never finer.
6. **Send only what the schemas name.** No audio, no IQ, no logbook. A signal report is sent only
   as `snr`, in a record or in a score request. The server refuses any key it does not know.
7. **Respect 429.** After a 429 the program MUST NOT make that kind of request again until the
   `Retry-After` seconds have passed. If it cannot read the header, it waits until the next whole
   hour of Unix time, which is the same moment.
8. **Do not resend a batch answered 200.** A repeated record is accepted again and uses up the
   operator's hourly allowance. Resend only where the reply table of Task D says to keep the batch
   or some of its records.
9. **Name the program.** Every request MUST carry `app` as `name/version`, and the same text as the
   `User-Agent` header where the platform lets you set it. The `GET` requests of Tasks H to L have
   no `app`: there the header alone names the program.
10. **Test as `Q0TEST`.** Anything sent by hand, by a test or by a development build MUST use the
    callsign `Q0TEST`. Use `Q1DX` and `Q2DX` for the stations called. A real callsign is used only
    for calls that happened.
11. **Never display a withheld score.** A score whose `show` is false MUST NOT reach the screen, a
    log, a tooltip or an export. The queue view of Task D is a screen too: it masks `p` where
    `shown` is false. Wherever scores are shown, the `attribution` text from the reply MUST be shown
    too. The same holds for the figures of `GET /v0/stats` (and `GET /status`): show their
    `attribution` where you show these figures. A second screen or device of the operator's, such
    as a phone or a browser, MAY show scores on the same rules: only scores whose `shown` is true
    are sent to it, it makes no OSN request of its own, and it shows the `attribution` text. Figures
    from the API are covered by its terms of use (<https://openspotting.org/terms>), not by CC BY 4.0,
    the licence of OSN's own tables in the monthly open dataset.
12. **Do not get in the operator's way.** Requests run off the user-interface and radio threads,
    with a timeout (the Companion uses 20 seconds). A failed request shows no dialog. Nothing
    retries faster than the waits in Tasks B and D, with one exception: in Tasks H to L a 503
    that is the first failure is retried after 60 seconds.

## 2. The integration, task by task

Do the tasks in order. Each ends with a check. Every request of Tasks A to G is a `POST` with the
header `content-type: application/json` and a UTF-8 body of at most 65,536 bytes.

Three rules hold for every body. A callsign is 3 to 11 characters from `A-Z`, `0-9` and `/`, in
capitals, with at least one letter and one digit. A key the server does not know is refused. A field
that may be null may be left out; every other field is required.

The operator's own callsign, `call` in every request, must also be shaped as an amateur callsign can
be: some part between slashes ends in a letter, does not start with two digits, has a digit as its
second, third or fourth character, and has no run of six digits. The server holds the callsign under
its base, the longest part so shaped; on a tie, the later one, since a prefix goes before the
callsign. So `Q1DX/P` and `VE3/Q1DX` are held as `Q1DX`, `Q1DX/QRPP` as `Q1DX` (`QRPP` has no
digit), and `Q2DX/Q1DX` as `Q1DX`. The other parts are not judged, so `Q0TEST/P` and `VE3/Q0TEST`
pass. Send the plain callsign all the same (section 4). An 11-metre (CB) group number or a shortwave
listener's number is refused: a 400, or an entry in `refused`, whose `why` starts
`call: must be an amateur callsign`. The stations called (`dx`) and the stations to score
(`targets`) keep the first rule only. The schemas in `schema/v0` give the same rule as a pattern.

What the host program must provide:

| Input | Used for |
| --- | --- |
| The operator's callsign and locator, from its settings | `call`, `me`, `grid` |
| The radio's band and the mode | `band`, `mode` |
| Each decoded message: time, sender, signal report in dB, whether it was addressed to the operator, whether it was RR73, RRR or 73 | score targets, `snr`, `init`, `ok` |
| Each transmission that really went on the air: time, and the station addressed or "CQ" | `t`, `ntx` |
| Each log entry: the station, band, mode and the time the contact ended | `ok`, `logged` |
| The clock, in whole seconds since 1970 (UTC) | every time |

If the program cannot tell when a transmission really went out, or has no decodes, it cannot make
records. Stop and tell the developer. Do not guess from other signals.

### Task A. Identify the program

**Goal.** The server can count this program's calls by name.

**Do.** Define one constant, `name/version`: a lower-case name with no spaces and no `/`, then the
version, such as `yourlogger/1.2.3` or `yourlogger/1.2.3-beta1`. It is 1 to 40 printable ASCII
characters. Put it in `app` in every record (required there), in every score request and station
description (optional there, send it anyway), and in the `User-Agent` header. A web page cannot set
`User-Agent`; `app` is enough. Only a plain version is counted: up to four numbers joined by dots,
then optionally `-alpha`, `-beta` or `-rc` and a number. The name is never a reason to refuse a
request. Until the name is added to `LISTED_PROGRAMS` in `src/outcomes.ts`, the program's calls are
counted under `other`. To be listed, write to the project.

A call counts toward the trial's test only if the program and version that sent it are known to use
`osn-outcome` 0.2.0 or later (the `init` rule of Task C). Records from older or unknown versions are
kept and still help the score learn, but do not count toward the test. To have your program's records
count, tell us the first version of your program built on `osn-outcome` 0.2.0 or later, by email to
hello@openspotting.org or by opening an issue on the public repository
(<https://github.com/kd9taw/open-spotting-network/issues>).

**Check.** Every `POST` in a captured session carries the same `app` and an equal `User-Agent`. A
`GET` of Tasks H to L carries the same `User-Agent` and no `app`.

### Task B. Ask for scores once a minute

**Goal.** While the radio is decoding FT8 or FT4, hold a fresh score for each station heard, and
keep the time of each successful request for Task C.

**When.** Every 60 seconds, if all of these hold: rule 2 is met; score display or record sending is
on; the mode is FT8 or FT4; the band is known; the callsign and locator are set; at least one
station is on the list. Otherwise make no request.

**Request.** `POST /v0/score`. Schema `schema/v0/score-request.schema.json`, example
`examples/v0/score-request.json`.

```json
{"v":1,"call":"Q0TEST","grid":"EN52","band":"20m","mode":"FT8","targets":[{"call":"Q1DX","snr":-12},"Q2DX"],"keep":true,"app":"yourlogger/1.2.3"}
```

- `grid`: the first four characters of the locator. `band`: as in section 4. `mode`: `FT8` or `FT4`.
  Ask only for the band and mode the radio is on. Scores for other bands are not asked for yet.
- `targets`: the stations decoded on this band and mode in the last five minutes, and the station
  the operator has selected to call if it is not among them. At most 250. Each item is a plain
  callsign, or `{"call":"Q1DX","snr":-12}`. `snr` is the signal report, in whole dB, of your latest
  decode of that station on this band and mode: the number in WSJT-X's UDP Decode message, or the
  one your own decoder gives. Send it for every station you decoded in those five minutes; send a
  plain callsign for a station you did not decode. `snr` must be a whole number from -40 to 60:
  round a decimal, and send the plain callsign rather than a value outside that range. Drop
  anything that is not shaped like a callsign first: one bad item refuses the whole request. The
  reply is the same either way. A program with no signal reports sends plain callsigns and is
  answered as before, with a less accurate score. Before your program first sends `snr`, change
  what the operator is told (Task F, points 2 and 4) and say in its release notes that signal
  reports are now sent.
- `keep`: required. `true` while the operator sends records, `false` otherwise. With `true` the
  server keeps its own copy of the reply, with the signal reports and the `app` sent, for up to
  eight days, to check records against. After that it keeps only the entry for a station the operator
  called, with its signal report and the `app`, for as long as that call's record. Each copy
  also holds what version 1 of the score was tested on: for each station, figures worked out
  from recent PSK Reporter spots, and how many calls other operators made to it and how many ended
  in a contact, with nobody named. After eight days it keeps these only for a station the operator
  called.

**When the operator starts calling.** A call with no successful score reply in the 180 seconds
before it makes no record (Task C, rule 11), and a station decoded since the last request has no
score yet. So when the operator starts calling a station that the last request on this band and
mode did not name (WSJT-X's Status shows it as the DX call, or the message ready to send is
addressed to it), make a request at once rather than waiting for the minute, with that station
among the targets. Make at most one such early request for each station, none sooner than 20
seconds after the request before it, and none while a failure's wait or a 429's `Retry-After` is
running. The next request then follows 60 seconds after it. With nothing decoded, make none.

**Reply.** Status 200. Schema `schema/v0/score-reply.schema.json`, example
`examples/v0/score-reply.json`.

```json
{"v":1,"asOf":1796346000,"ttl":120,"me":null,
 "scores":[{"call":"Q1DX","p":null,"show":false},{"call":"Q2DX","p":null,"show":false}],
 "attribution":"(the credit line, as the server sends it)"}
```

- `scores` has one entry for each target, in the order asked. `me` is always null.
- `p` is a number from 0 to 1, or null for "no score". Hold nothing for a null.
- For a number, hold `{p, shown}` under the station's plain callsign, the band and the mode, where
  `shown` is `show` and "the operator has score display on". Hold it for `ttl` seconds from the
  reply, then forget it, and anything made from it. Do not store a score with a log entry, show it
  later or export it (to ADIF or any other file). It goes only into the call's record (Task C).
- Display a score only when its `shown` is true: `p` times 100, as a whole percentage. For every
  other station show a dash or nothing. A withheld score and a missing score MUST look the same.
- Show the `attribution` text wherever scores can appear, exactly as the reply gives it.
- Show the number only. Give it no colour, word or symbol that depends on its value, such as
  "likely" above 50%. OSN names no such point. This holds until a published test shows how the
  percentages matched what happened.
- A score triggers nothing: no sound, pop-up or notification, for a shown score either.
- While a version of the score is being graded, from its start to its test, make nothing from
  several scores: no count, average or other summary of a band or a list. Do not sort or order a
  list by score, by the operator's choice or on its own, and do not break ties by score. A summary
  or a sort steers calls to the withheld stations too, and that would spoil the test. These limits
  may loosen after the trial's test.
- A score is for the band and mode it was asked for. FT8 and FT4 decode far weaker signals than CW
  or phone, so a station workable in FT8 may be unworkable in CW and is often unworkable on phone.
  Do not show an FT8 or FT4 score for a CW or phone contact. A low score does carry over: a path
  that is not workable in FT8 is very unlikely to be workable in CW or phone. That sentence explains
  the score. It is not something to display: on a CW or phone screen show nothing made from an FT8
  or FT4 score, not even a caution.
- Remember when each successful request was made, for Task C. Keep each time for 1,980 seconds.

**Today** every `p` is null and every `show` is false, because the score is still being learned.
Build the display anyway and test it against a mock. Only FT8 on 160, 80, 40, 30, 20, 17, 15, 12 and
10 m is scored today, so FT4 gets no number. A change to that would come as an announced new version
of the score. When scores begin, the server will withhold about half from each operator: those have
a number in `p` and `show: false`.

**Errors.** Any failure (no reply, a status that is not 200, a body that does not parse) doubles the
wait: 120, 240, 480, then 600 seconds, and stays at 600. A success returns it to 60. A 400 means the
request is wrong: read `why`. A 429 means the limit of 240 score requests an hour from one internet
address was reached: follow rule 7.

**Check.** Against a mock that answers `p: 0.62, show: true`, `p: 0.4, show: false` and `p: null`:
the first station shows 62%, the other two look identical. No more than one request goes out in any
60 seconds, apart from one early request for each station the operator starts calling. After the mock is stopped, the waits are 120, 240, 480, 600, 600.

### Task C. Track calls and make records

**Goal.** One record for each call that counts, the same as every other program would make from the
same events.

**Two ways.** Use the Rust library `osn-outcome` (`crates/osn-outcome`, Apache-2.0, no radio,
network, file or clock access), or port the rules below to your language. A port MUST pass all 26
cases in `examples/v0/cases/`.

The library's calls, after the dependency line for `Cargo.toml`:

```
osn-outcome = { git = "https://github.com/kd9taw/open-spotting-network", rev = "<full commit hash>" }

Tracker::new(my_call, my_locator, app)
on_cq(t)                                       the operator transmitted a CQ
on_tx(t, to, band, mode, score)                a transmission addressed to a station went out
on_decode(t, from, snr, to_me, band)           the radio decoded a message from a station
on_sign_off(t, from, band, mode)               the station sent the operator RR73, RRR or 73
on_logged(qso_time, call, band, mode)          a contact went into the log; qso_time is when it ended
on_band_click(...)                             withdrawn: never call it
tick(now) -> records                           every few seconds; each settled record, once
has_fresh_reply(record, reply_times)           the 180-second rule below
```

`score` in `on_tx` is what Task B holds for that station at that moment, or none. A program that
reads WSJT-X's UDP messages can use `crates/osn-wsjtx`, which feeds the library from them.

**The rules, for a port.** All times are whole seconds. `t` is the first transmission.

1. A station is its plain callsign, in capitals: of the parts between slashes, the longest shaped as
   an amateur callsign (ends in a letter, does not start with two digits, has a digit as its second,
   third or fourth character, has no run of six digits), the later on a tie; with no such part, the
   longest, the first on a tie. `Q1DX/P`, `VE3/Q1DX`, `Q2/Q1DX` and `Q1DX` are one station. This
   rule came with `osn-outcome` 0.2.1; older versions took the longest part. An attempt is kept per
   station, band and mode.
2. The first transmission addressed to a station starts an attempt and sets `t`.
3. `ntx` counts the transmissions to that station from `t` to `t + 600`, both included. An attempt
   with fewer than 2 makes no record.
4. `ok` is true if, from `t` to `t + 600`, the contact was logged (by the time the contact ended,
   not the time the entry was written) or the station sent the operator RR73, RRR or 73. `logged` is
   true only for the log entry.
5. The attempt settles at once when it is logged. Otherwise it settles at `t + 900`. A 73 alone does
   not settle it: the log entry usually follows.
6. A transmission to the same station on the same band and mode before `t + 1800` belongs to the
   same attempt. It is counted up to `t + 600`, or until the attempt settles, and ignored after
   that. From `t + 1800` on, it starts a new attempt. Another band or mode is another attempt.
7. `snr` is the signal report of the last decode of the station on that band, if that decode was at
   most 120 seconds before `t`, and `snrAge` is how many seconds before. Otherwise both are null. A
   decode after `t` does not change them.
8. `init`: take the last time the station addressed the operator before `t`, not the first. This rule
   came with `osn-outcome` 0.2.0; older versions of the library used the first time instead.
   `cq` if that was at most 300 seconds before `t` and within 120 seconds after the operator's
   latest CQ before it. `tail` if it was at most 300 seconds before `t` and not within 120
   seconds after a CQ. Otherwise `me`.
9. `p` and `shown` are the score held at `t`, or both null. A later score changes nothing.
10. `call` is the operator's plain callsign. `me` is the first four characters of the locator.
11. **The 180-second rule.** Keep a call record only if a successful score request was made at a
    time `r` with `r <= t <= r + 180`. Drop every other call record: the server could not use it. So
    with no connection, calls make no records.

**Do not make band-change records.** `kind: "qsy"`, a record of a click on a station in a list, was
withdrawn on 2026-12-15 (rev 50 of `api-changes.json`). The server still answers one as it did, and
stores it nowhere. Never call `on_band_click`, and drop any such record still in the queue.

**A record.** Schema `schema/v0/outcome-request.schema.json`, example
`examples/v0/outcome-request.json`.

```json
{"v":1,"kind":"call","call":"Q0TEST","app":"yourlogger/1.2.3","t":1796345100,"band":"20m","mode":"FT8",
 "me":"EN52","dx":"Q1DX","snr":-12,"snrAge":30,"ntx":4,"init":"me","p":null,"shown":null,"ok":true,"logged":true}
```

What the server checks in each field (the schema states the same rules):

- `v`: 1. `kind`: `call` (`qsy` is withdrawn). `call`, `dx`: callsigns. `mode`: `FT8` or `FT4`.
  `app`: 1 to 40 printable ASCII characters. `band`: 1 to 8. `me`: exactly four characters.
- `t`: whole seconds since 1970, at most 7 days old and at most 600 seconds ahead.
- `snr`: null or a whole number from -40 to 60. `snrAge`: null or a whole number from 0 to 600.
  `ntx`: a whole number from 2 to 500. `init`: `me`, `cq` or `tail`.
- `p`: null or a number from 0 to 1. `shown`: null, true or false. `ok`, `logged`: true or false,
  and `logged` true requires `ok` true.

**How the server pairs a record.** It looks for its own kept copy of a score reply made in the 180
seconds before `t`, for the same callsign, the same `band` text and the same `mode`, that includes
the station called. So `band` in a record must be written exactly as in the score request, and the
station must have been among the `targets`. A record that reaches the server about two days or more
after its call (2 days less 180 seconds after `t`, or later) is stored but paired with no copy, so
it does not count in the test. Send records soon after the call.

**Check.** Every file in `examples/v0/cases/` passes. To run a case: make a tracker from `station`;
apply `events` in the order listed; on `scoreReply` remember its `t`; on `tick` take the settled
records, apply the 180-second rule, and compare them with `expect` as JSON, in order.
A port without band changes skips every `bandClick` event and every `qsy` record in `expect`.
`examples/v0/README.md` describes each event.

### Task D. Queue and upload records

**Goal.** Every kept record reaches the server once, and the operator can see what is waiting.

**Queue.** Keep kept records in a file, one JSON record to a line, oldest first. Show the operator
that file as it is, with one exception: where a record's `shown` is false, mask its `p` on screen,
and say so in a short note beside the view. The file and the bytes posted stay as they are. Give a
button that deletes the unsent records. Bound it: 500 records is a
sound bound, dropping the oldest. Before each upload drop records whose `t` is more than six days
old. The server refuses anything over seven. Remove a batch only if the queue still starts with
those records: the operator may have deleted them meanwhile.

**Upload.** At most once every 300 seconds, while record sending is on and the queue is not empty:
`POST /v0/outcome` with the oldest 50 records as `{"records":[...]}`. Fifty is the most the server
takes in one request. The limits are 200 records an hour from one callsign at one internet address,
and 600 an hour from one address. Every program at that address shares them. An IPv6 address counts
by its /64: every machine in one /64 shares them too.

**Reply.** Schema `schema/v0/outcome-reply.schema.json`, examples `examples/v0/outcome-reply.json`
and `examples/v0/outcome-refused-reply.json`.

```json
{"accepted":1,"refused":[{"i":1,"why":"band: must be 1 to 8 printable characters"}]}
```

`refused` gives each refused record's place in the batch, `i`, counted from 0, and its first fault.

| Reply | Do |
| --- | --- |
| 200 | Remove the whole batch, the refused records too. Sending those again gets the same answer. |
| 400 or 413 | The batch itself is malformed. Remove it and report `why`. |
| 429 | The body still carries `accepted` and `refused`. Keep the records whose `why` begins `limit:`. Remove the rest: they were taken, or refused for what they are. Then follow rule 7. If you cannot do this, keep the whole batch: records already taken are accepted again, stored once, and use allowance again. |
| 503 | Keep the whole batch; try again at the next upload. |
| Any other status, or no reply | Keep the batch. Try again at the next upload, no sooner. |

**Check.** Against a mock, one test for each row of the table. The bytes posted equal the lines in
the queue file. A batch answered 200 is never posted again. A record with `shown: false` and a
number in `p` shows no number in the queue view.

**Decode history (optional).** A program that uploads a receiver's decode history from ALL.TXT,
`POST /v0/heard/history` (`api-changes.json` revs 38 and 42), makes a random key once, on its first
run: 128 bits or more, 32 to 128 letters, digits, `-` or `_`, kept with its settings, never derived
from an address, a machine or a person, never shown or logged. Make a new key only when none has
been kept: if the kept key cannot be read, or a new one cannot be saved, send no history rather
than a different key. It sends that key in the `osn-install-key` header with every part, the same
key on every part and across restarts. The header is for native programs: a browser's preflight
does not allow it. A callsign's history belongs to the first key that sends it: a part under
another key is answered 409 with a `why`. Show that `why` to the operator and send no more of that
callsign's parts. A part may say its format with `?fmt=` (rev 56), 1 when left out: 1 is a part
whose transmitting slots carry only `tx: true`, as the OSN Companion 0.4.0 sends; 2 is a part whose
transmitting slots carry `msg` and `df` where known (rev 54). Any other value is answered 400. A
part in a higher format replaces the one held for the same day and part, even when shorter; a part
in a lower format than the one held for the same day and part is answered 200 `"newer held"` and
not taken. A lower-format part of a day held split another way is answered `"stored"` but is not
read while a complete split in a higher format is held. Within one format the longer part is kept,
as before. Treat `"newer held"` as you treat `"longer held"`: the part is done. A history batch may
also carry `left` (rev 57), a whole number: the decodes of that day your program left out because
their band was not certain (WSJT-X 1.8.0 to 2.0.0 decodes whose dial no transmission proved). It is
the day's whole count: put the same number on every batch of that day, in every part, under every
callsign you send that day, never a share of it, and leave it out when there were none. A reader
takes it once per day and install key (the parts' owner), not once per callsign, and never adds it
up across batches or callsigns. A live batch must not carry it.

### Task E. Describe the station (optional)

**Goal.** If the operator chooses, the server learns their power and antenna.

**Do.** `POST /v0/station` when the operator saves these details, only while record sending is on,
and only when they differ from what was last sent. Do not retry a failed post on a timer. Schema
`schema/v0/station-request.schema.json`, example `examples/v0/station-request.json`.

- `v`: 1. `call`: the operator's callsign. `powerW`: null or watts, 0.01 to 2000.
- `antenna`: null or an object. In it, `kind` is `dipole`, `vertical`, `yagi`, `loop`, `endfed`,
  `magloop` or `other`, and `note` is required, may be empty, and has at most 80 visible characters.
- Optional in `antenna`: `heightM`, metres above ground, 0 to 300; `direction`, `omni`, `fixed` or
  `rotatable`; `gainDbi`, -30 to 40; and for a vertical, `mount`, `ground` or `raised`, and
  `radials`, a whole number from 0 to 500.
- `grid`: null or a locator of 4 or 6 characters. See rule 5.

**Reply.** 204 with no body. Do not parse one. A 400 carries `{"why": "..."}`. The limit is 20 an
hour from one address. Each new description is added beside the earlier ones.

**Check.** Posting `examples/v0/station-request.json`, which is under `Q0TEST`, answers 204.

### Task F. Settings and what the operator is told

**Goal.** The operator decides, knowing what is sent.

**Settings.** At least: a switch for sending records; a switch for showing scores; the queue view
and its delete button from Task D; one status line saying what happened last ("Sent 3 records",
"Could not reach the server, trying again in 10 minutes"). While the switch for sending records or
the switch for showing scores is on, score requests go out. Say so beside those two. With every OSN
switch off, nothing is sent to OSN at all.

**What the operator must be shown before anything is sent** (rule 2). Use your own words, in the
operator's language. Leave none of these out (a program with only some of Tasks H to L: see "The operator decides" there):

1. While sending is on, each time the operator calls a station at least twice, one record is sent.
   It carries their callsign. It says when they called, on which band and mode, from which
   four-character locator, which station, how strongly the radio heard it, how many times they
   transmitted, and whether it ended in a contact. After each test of the score, every call made
   between the start of the tested version and the test is published without the callsign: a number
   in its place, the same for all of one operator's calls in that test, the hour, band, mode, score,
   signal report, whether a contact was made, and the station called. Published calls cannot be
   taken back. Someone who compares these calls with public reception reports, or the station
   called, may be able to tell which number is the operator, and so see all their calls in that
   test. This is more likely while few operators take part.
2. About once a minute the program also sends their callsign, four-character locator, band and mode,
   and the callsigns the radio is decoding, each with how strongly the radio heard it (the dB
   figure). While records are being sent, the server keeps its own copy of each reply, with the
   signal reports sent, for up to eight days; after that, only the part for a station they called,
   for as long as that call's record.
3. The server sees their internet address, as any server does.
4. Not sent: audio or the logbook.
5. How to stop: the names of the switches, and where they are.
6. The full detail is at <https://openspotting.org/your-data>. Link to it.
7. To have records removed, write to hello@openspotting.org and name the callsign.

**Check.** On a fresh install, with a network capture running: no request to `api.openspotting.org`,
and no DNS lookup for it, before the operator has seen that text and accepted or switched OSN on.
After every OSN switch is turned off: no request.

### Task G. Test end to end

1. **The rules and the replies.** Run the 26 cases (Task C). Test Tasks B and D against a mock server
   of your own. The live server withholds every score today, so only a mock can test the display.
2. **The records your program makes.** In a test build, set the callsign to `Q0TEST`. Take records
   the program produced and send them to `POST /v0/check`. It takes the same body as `/v0/outcome`,
   runs every check and stores nothing.

   ```
   curl -X POST https://api.openspotting.org/v0/check -H 'content-type: application/json' \
     -H 'user-agent: yourlogger/1.2.3' --data @records.json
   ```

   The reply must be `{"accepted":N,"refused":[]}` with N the number sent. `t` must be recent, so do
   not reuse the fixed times in the example files.
3. **A whole server, if you want one.** <https://openspotting.org/developers/testing> shows how to
   run the server on your own machine. Always pass the three feed settings shown there: a local
   server must never connect to the real public feed of reception reports, which volunteers run.

### Tasks H to L. Figures to show: what holds for all of them

Five requests give figures built from the public reception reports OSN reads. Four are about areas:
where the operator is likely to be heard (Task H), which DXCC entities are likely heard next hour
(Task I) or were heard in the last minutes (Task J), and which bands are open (Task K). The fifth is
about one station: its report card (Task L). None is needed to take part, and a program may add any
of them without Tasks B to E.

**The request.** A `GET` with no body. Only Task L's names a callsign. Nothing but the parameters
named in each task is read. In Tasks H to J any other, or one given twice, is refused with 400; in
Tasks K and L it is ignored without a word, so check the spelling. Do not add `app` to the address:
the `User-Agent` header alone names the program (rule 9). A page in a browser sends the browser's own
and must not try to set it: the server's preflight allows no added header but `content-type`.

**The operator decides.** Rules 2 and 3 hold here too. Give these figures a switch of their own,
apart from the switches for records and scores. With it off, the program makes none of these
requests. Before the first request the operator sees a text that says, for the tasks the program has:

- for Tasks H to K: that the program sends their four-character locator, or its first two letters,
  and in Tasks H to J the band, and that their callsign is not sent with them;
- if the program uses `offset` (Task H): that it reads their report card, which sends their callsign,
  and then sends the sending figure from that card, in dB, with the locator and the band;
- for Task L: that asking for a report card sends the callsign it is about;
- points 3 to 6 of Task F: the internet address, what is not sent, the switch that stops it, and the
  link.

A program that also does Tasks B to E adds these to its text of Task F. A program with only
some of Tasks H to L leaves out points 1, 2 and 7 of Task F: they describe records and score requests, and
it sends none.

**A site or server with many users.** It may ask for the area figures (Tasks H to K) of the places its
users ask about, not only of one operator's own square or field. It keeps one copy of each reply,
serves all its users from that copy, and asks again no more often than the figures change (the table
below). It shows the credit, the `attribution` text, to every user who sees the figures. It MUST NOT
fetch every area on a timer. Report cards stay one callsign at a time, when a user asks for that card.
The switch and the text above are for a program that sends an operator's own locator from their own
computer. For heavy use, see the terms of use, section 5.

**When to ask.** Only while the figures are on the screen or, in Tasks H, I and K, while a notice the
operator set up needs them. In Tasks H to K a program asks only for the operator's own square or
field; for a site or server, see above. In Tasks H to K a program may go on asking for up to 90
seconds after the operator closes the figures, still no sooner than the table allows; when the switch
goes off it stops at once. Hold each reply, and ask again only once new figures are due:

| Request | New figures | Ask again no sooner than |
| --- | --- | --- |
| `GET /v0/reach` | every 15 minutes | `nextAsOf` and 1 minute |
| `GET /v0/dxcc/next` | once an hour | `nextAsOf` and 9 minutes |
| `GET /v0/dxcc/heard` | at most once a minute | `nextAsOf`, and 1 minute after the last request |
| `GET /v0/bands/now` | every 15 minutes | `nextAsOf` and 1 minute |
| `GET /v0/stations/{call}/card` | once a day | 1 hour later (see Task L) |

If a reply to Tasks H, I or K then has the same `asOf` as before, the new figures are late. Our
advice, not a limit the server sets: wait five minutes between tries.

Go by `nextAsOf` in the reply, not by the `cache-control` header: replies are kept at the edge, and a
kept one can arrive with a longer `max-age` than the server gave it. The report card has no
`nextAsOf`. Where the platform has an HTTP cache of its own, ask past it; in a web page that is
`fetch(url, {cache: "no-store"})`.

**Errors.** A 400 or a 503 from these requests carries `{"why": "..."}`.

- 400: the request is wrong. Read `why`, and do not send the same request again.
- 503: there are no figures, they are out of date, or the server cannot make them just now. The body
  also has `asOf`, the time of the last figures, or null (not in Task L). Show that there are no
  figures. Wait 60 seconds before the first retry, as `Retry-After` says (Task L sends none).
  This is the one exception to rule 12. If that retry fails too, go on with the waits of Task B: 120,
  240, 480, then 600 seconds.
- No reply, any other 5xx, or a body that does not parse: the waits of Task B from the start, 120
  seconds first. The exception is not for these.
- Failures of both kinds in a row share one row of waits. The 60 seconds are only for a 503 that is
  the first failure since a success, or since the program started. After any other failure a 503 takes
  the next wait of Task B: no reply and then a 503 give 120 and 240 seconds.
- 429: rule 7.

A success ends the waits. Never show old figures as if they were new: the server stops giving reach
and band figures older than 45 minutes and DXCC forecasts older than 75 minutes, counted from `asOf`, and a
program drops the ones it holds at the same age. A report card is still given when it is old, and
says so in `stale`.

**What to show with them.** The `attribution` text from the reply, exactly as sent, wherever the
figures are; the mode or modes they cover; and the time they were made (`asOf`). The figures are live
replies, covered by the API's terms of use (<https://openspotting.org/terms>), not by CC BY 4.0. A
null, a missing entry or an empty list is "no figures": never show it as 0, as "closed" or as
"nobody". When the reply has `"reduced": true` (Tasks H, I and K), the server lacked part of
yesterday's figures, as a day after an outage, and made the forecast without them. It is a little less
accurate. Show it as usual, with the words "reduced forecast" beside it. The field is absent otherwise.

Chances come in hundredths, so 1 and 0 are rounded figures, not certainties. Our advice: show a
chance of 1 as "over 99%" and one of 0 as "under 1%".

**What a program must not do with them.**

- Never key a radio, start a call or choose whom to answer from them (rule 1).
- Do not present a figure as the chance of a contact, or as a promise that anybody will hear the
  operator. These are not the score of Task B; do not combine them with it or put one in its place.
- Do not claim that they are better than VOACAP or any other propagation prediction. OSN makes no
  such claim.
- Do not use them for CW or phone. They count FT8, or FT8 and FT4, which are decoded from far weaker
  signals than CW or phone needs.

### Task H. Show where the operator is likely to be heard (optional)

**Goal.** A map or list of areas: for a station sending FT8 from the operator's square on one band,
where a receiver is likely to report it in the next hour.

**Request.** `GET /v0/reach?square=EN52&band=20m`

- `square`: required. A four-character locator, or a two-letter field such as `EN`. Either case is
  taken. A longer locator is refused, not shortened: cut it to four characters first.
- `band`: required, written exactly so: `160m`, `80m`, `60m`, `40m`, `30m`, `20m`, `17m`, `15m`,
  `12m`, `10m` or `6m`. No other band has figures.
- `offset`: optional. See below. Leave it out at first.

**Reply.** Status 200. Schema `schema/v0/reach-reply.schema.json`, example
`examples/v0/reach-reply.json`. The values here are made up.

```json
{"v":1,"asOf":1797300000,"nextAsOf":1797300900,"square":"EN52","band":"20m","mode":"FT8",
 "window":60,"offset":3,"floor":5,
 "fields":[{"field":"FN","chance":0.81,"receivers":212},{"field":"JO","chance":0.34,"receivers":96},
           {"field":"PM","chance":0.02,"receivers":null}],
 "attribution":"(the credit line, as the server sends it)"}
```

- `v`: 1. `square` and `band`: what was asked, the square in capitals.
- `asOf`: when the 60 minutes the figures are built from ended, in Unix seconds. The chances are for
  the 60 minutes from then. `nextAsOf`: when the next figures are due, 15 minutes later.
- `mode`: always `FT8`. `window`: always 60, the minutes each figure covers.
- `offset`: what the server used: a whole number of dB, `"none"`, or null when none was sent.
- `floor`: the fewest stations a `receivers` count may describe, 5 today.
- `fields`: one entry for each Maidenhead field where a station reported any FT8 on the band in the
  60 minutes before `asOf`, in alphabetical order. There is no figure for a field that is
  not listed, and an empty list holds no figures at all. Either can mean that no station there
  reported, or that the server's own record of the reports has a gap: a long gap can empty the list,
  a shorter one can drop fields, and the status is 200 all the same. The reply does not say which.
  Show "no figures", never 0, "closed" or "nobody".
  - `field`: the two letters of the receiving field.
  - `chance`: from 0 to 1, in hundredths: the chance that at least one receiver in that field
    reports the station, if it transmits and somebody somewhere reports it. Null for every field
    when the server's own record of the reports has a gap in the last 60 minutes, or any 5 minutes
    of them held fewer than 5,000 reports, all bands, FT8 and FT4 together.
  - `receivers`: how many different stations in the field reported any FT8 on the band in those 60
    minutes. Null when fewer than 5 stations did, or when the record has a gap or such a quiet 5
    minutes. A null here does not take away the `chance` beside it.
- `attribution`: the credit to show.

**`offset`, from the report card.** The report card is `GET /v0/stations/{call}/card`, in the shape
of `schema/v0/card-reply.schema.json`. If you use it, `offset` is the operator's own measured
sending figure on that card for FT8 and the band asked about (`sending.db`), as in
`GET /v0/reach?square=EN52&band=20m&offset=3`.

- It is a number of dB from -30 to 30, with at most one decimal and no plus sign. Send `sending.db` as
  the card gives it; do not round it. The server rounds it to a whole dB, a half upwards (2.5 to 3,
  -2.5 to -2). A figure beyond -30 or 30 is refused with 400: leave `offset` out.
- The figure may be used until the card it came from is 12 days old, counted from the card's `asOf`,
  also when its `stale` is true. After that, leave `offset` out. It is renewed when the operator opens
  their card again: what the new card says then takes its place. A program never asks for the card by
  itself for this.
- When the card has no sending figure for FT8 on the band, leave `offset` out. Leaving `offset` out is
  always allowed. Send `offset=none` only when the operator's own card, just read, has the `status`
  `none`: for 15 minutes after that reply and no longer. Such a card is not proof of silence: the
  server follows at most 20,000 stations that have no daily card, and counts new reports once a
  quarter hour. For a station that is being reported, `none` makes the chances worse (graded on 21 to
  26 December 2026: about 13% more error). The three choices give different chances.
- Never send the `db` of `early` (Task L): it is not a full sending figure, and the server was not
  fitted for it.
- If the card's `status` is `provisional`, leave `offset` out, whatever `sending` holds: the server's
  forecast was fitted only with the figures of full cards.
- It is never a guess, and never a figure for more power or another antenna: the server was not
  fitted for that.
- Without it, the chances are for a station the server knows nothing about. For stations that nobody
  had reported for a day or more, they were graded on 19 to 26 December 2026. With no sending figure
  on the band (on the card of 14 December) they ran high: 18% on average, and 15% happened, after one
  to five days without a report; 15%, and 6% happened, after more than five. With a figure there, but
  not sent, they ran a little low: 19%, and 21% happened.
- Reading the card sends the operator's callsign, and `offset` sends a figure from it. The operator
  is told both first (see "The operator decides" above).

**Suggested words (advice).** "Chance that a receiver in this area reports you in the next hour, if
you are on the air and being heard somewhere." Not "will hear you", not "workable", and nothing
about power or antennas.

**Check.** With the operator's locator set to six characters, the request carries four. In every
mock reply here, move the times to the present: `asOf` is the latest quarter hour and `nextAsOf` 15
minutes later. Against a mock that answers the example so moved, PM shows 2% with no receiver count.
With the example's own times, which are long past, no figures appear. Against one where every
`chance` is null, or `fields` is empty, the screen says "no figures" and no percentage appears.
Against a mock that always answers 503, no figures are shown and the waits are 60, 120, 240, 480,
600, 600 seconds. With the mock stopped from the start, they are 120, 240, 480, 600, 600.

If the program uses `offset`, check this too. With `examples/v0/card-reply.json` as the operator's
own card, its `asOf` moved to the last midnight UTC: the request for 20m carries `offset=2.1`, the
one for 15m carries no `offset`, and none carries -1.8. With that `asOf` 13 days ago, no request
carries `offset`, and the program does not ask for the card. With
`examples/v0/card-provisional-reply.json`, its `asOf` moved to the latest quarter hour, no request
carries `offset`. With a card whose `status` is `none`, no request carries `offset=none` later than
15 minutes after that reply.

### Task I. Show the DXCC entities likely heard next hour (optional)

**Goal.** A list that answers "which DXCC entities are being heard around here, and which are likely
in the next hour?": for one Maidenhead field, each entity and band.

**Request.** `GET /v0/dxcc/next?field=EN`, or for one band `GET /v0/dxcc/next?field=EN&band=20m`

- `field`: required. The first two letters of the operator's locator, in either case. A four-character
  locator is refused.
- `band`: optional, one of the names listed in Task H, written exactly so. Without it the reply holds
  every band. A program that shows several bands asks once without it, not once for each band.

**Reply.** Status 200. Schema `schema/v0/dxcc-next-reply.schema.json`, example
`examples/v0/dxcc-next-reply.json`, of which this shows two entities. The values here are made up.

```json
{"v":1,"asOf":1797346800,"nextAsOf":1797350400,"field":"EN","band":null,"window":60,
 "modes":["FT8","FT4"],"measured":true,"floor":0.05,"cut":"2026-12-12T00:00:00Z","nextWhy":null,
 "entities":[
  {"id":230,"name":"FEDERAL REPUBLIC OF GERMANY","bands":[
   {"band":"40m","heard":false,"next":0.12,"usual":1,"days":7},
   {"band":"20m","heard":true,"next":0.71,"usual":6,"days":7}]},
  {"id":248,"name":"ITALY","bands":[{"band":"15m","heard":false,"next":0.41,"usual":3,"days":7}]}],
 "attribution":"(the credit line, as the server sends it)"}
```

- `v`: 1. `field`: the field asked for, in capitals. `band`: the band asked for, or null for all.
- `asOf`: a whole UTC hour, in Unix seconds. `heard` covers the 60 minutes before it, `next` the 60
  minutes after it. `nextAsOf`: one hour later. The new figures appear a few minutes after that.
- `window`: always 60, the minutes each figure covers. `modes`: the modes counted, together. Show
  them: an entity on the air only in another mode is not counted.
- `measured`: false when the server's own record of the reports has a gap of more than five minutes in
  the hour before `asOf`, or lacks part of that hour, or any 5 minutes of that hour held fewer than
  5,000 reports, all bands, FT8 and FT4 together. Then `entities` is empty. Say "not measured",
  never "nothing heard". A shorter gap leaves it true, and can still hide an entity.
- `floor`: the lowest chance that gets a band listed by itself (see `entities`).
- `cut`: the forecast was fitted on hours before this time. For information; no need to show it.
- `nextWhy`: normally null. A text when the server is withholding its forecast: it checks the
  forecast every hour against what was then heard, and stops giving it while over the last 7 days it
  did no better than a simple one. Then every `next` is null and `heard` still holds. Show the text
  as sent, or say that the forecast is withheld.
- `entities`: each entity with at least one band listed, the one with the highest `next` first and
  those with none last. The order says nothing else about an entity. A band is listed when `heard`
  is true or `next` is at least `floor` (0.05). One that is not listed was not heard in the hour,
  and either its chance is lower, it has no forecast, or it was not heard from the field in the last
  7 days. An entity can also be missing, or have `heard` false, because no station in the field was
  receiving or because of a short gap. So an empty list with `measured` true is "no figures" too,
  never "closed" or "nobody".
  - `id`: the DXCC entity's number, as ADIF lists it and as PSK Reporter gives it for the sending
    station. `name`: its name in ADIF 3.1.8, or null for a number that list lacks; then show the
    number. One wrong report can show an entity as heard for an hour.
  - `bands`: the entity's listed bands, from 160m to 6m, each with the four figures below.
  - `heard`: whether at least one receiver in the field reported at least one station of the entity
    on the band in the 60 minutes before `asOf`.
  - `next`: the chance, from 0 to 1 in hundredths, that this happens in the 60 minutes from `asOf`.
    Null when `nextWhy` says why, while the server does not hold every earlier hour the forecast
    needs (the two before, and 18 of the last 24; without the same hours yesterday it is given and
    the reply is marked `reduced`), and always outside the 60 busiest fields, for which there is no
    forecast.
  - `usual` and `days`: on how many earlier days it was heard in the same 60 minutes of the day as
    `heard`, out of how many days measured, at most the last 28. Show both: "6 of 7 days".
- `attribution`: the credit to show.

**Notices.** The server sends none. A program that tells the operator about an entity compares the
replies itself, against limits the operator sets. The notice informs the operator and does nothing
to the radio.

**Suggested words (advice).** "Chance that a receiver in your field hears this entity in the next
hour." These figures are about any receiver in the field, not the operator's own, and say nothing
about whether the entity will hear the operator. Do not write "workable", "open to you" or "you will
hear".

**Check.** In every mock reply here, move the times to the present: `asOf` is the latest whole hour
and `nextAsOf` one hour later. Against a mock that answers the example so moved, Italy on 15m shows
41% and "not heard in the last hour". With the example's own times, which are long past, no figures
appear. Against one with `"measured": false` and no entities, the screen says "not measured". Against
one with a text in `nextWhy` and every `next` null, `heard` still shows and no percentage appears.

### Task J. Show the DXCC entities heard in the last minutes (optional)

**Goal.** A list that answers "which DXCC entities have been heard around here just now, and how long
ago?": for one Maidenhead field, each entity and band a receiver in the field heard in the last 25
minutes, with the time of the latest report. What "Tasks H to L. Figures to show: what holds for all
of them" says holds here too: the request, the operator's switch and text, the errors and what to
show.

**Request.** `GET /v0/dxcc/heard?field=EN`, or for one band `GET /v0/dxcc/heard?field=EN&band=20m`

- `field` and `band`: as in Task I, read as strictly. Any other parameter, or one given twice, is
  refused with 400.

**Reply.** Status 200. Schema `schema/v0/dxcc-heard-reply.schema.json`, example
`examples/v0/dxcc-heard-reply.json`, of which this shows two entities. The values here are made up.

```json
{"v":1,"asOf":1797346830,"nextAsOf":1797346896,"since":1797345330,"field":"EN","band":null,"window":25,
 "modes":["FT8","FT4"],
 "entities":[
  {"id":291,"name":"UNITED STATES OF AMERICA","bands":[
   {"band":"40m","last":1797346735,"receivers":"several"},
   {"band":"20m","last":1797346812,"receivers":"several"}]},
  {"id":248,"name":"ITALY","bands":[{"band":"15m","last":1797345700,"receivers":"one"}]}],
 "attribution":"(the credit line, as the server sends it)"}
```

- `v`: 1. `field`: the field asked for, in capitals. `band`: the band asked for, or null for all.
- `asOf`: Unix seconds. The figures hold the reports the server had received by then. `nextAsOf`:
  ask again no sooner. Figures are made at most once a minute and kept until then.
- `window`: always 25, the minutes the figures cover, up to `asOf`. The feed passes on one
  receiver's report of one station about once in 20 minutes. `modes`: the modes counted, together.
  Show them.
- `since`: the server's record of the feed is whole from here to `asOf`. Normally `asOf` less the
  window. Later after a restart, a lost connection or a hole in the record, and equal to `asOf` just
  after a restart. Then an entity heard only before `since` can be missing, or shown with an earlier
  time than its last. Show that wherever an entity's absence would be read as a fact.
- `entities`: each entity with at least one band listed, the one with the latest report first (with
  `band` given, on that band); ties by `id`. The order says nothing else about an entity. An entity
  or band not listed was not reported to the server in the window: that never means it is not on the
  air, or has stopped. An empty list means no report was received: the field may have no receiver
  reporting. Never show it as "closed", "nobody" or "nothing heard".
  - `id`: the ADIF country number PSK Reporter gives the sending station. `name`: its name in ADIF
    3.1.8, or null for a number that list lacks. One wrong report can list an entity.
  - `bands`: the entity's listed bands, from 160m to 6m, each with the two figures below.
  - `last`: the Unix time when a receiver in the field last heard a station of the entity on the
    band, as the receiver's report gives it; never after `asOf`. Count the minutes ago from the
    present time, not from `asOf`. A time later than the present is shown as "just now": the
    computer's clock is behind. Drop a line once its `last` is more than `window` minutes before the
    present time. It is the time of the last report, not proof that the entity has
    stopped since: a report can take minutes to arrive.
  - `receivers`: `one` or `several`, whether the window's reports came from one receiving station in
    the field or from more. One is weaker evidence: a single receiver's false decode looks the same.
    Say when it is one.
- `attribution`: the credit to show, exactly as sent.

**When to ask.** Only while the figures are on the screen, and only for the operator's own field
(a site or server: the fields its users ask about):
never in the background, but for the 90 seconds that "When to ask" under Tasks H to L allows after
they are closed, and not for a notice. Hold each reply, and ask again no sooner than
`nextAsOf`: the server makes new figures at most once a minute and gives the held ones until then.
Also never send the same request again sooner than 60 seconds after the last one, whatever `nextAsOf`
says: when the computer's clock is ahead, `nextAsOf` is already past when the reply comes.
Go by `nextAsOf`, not by the `cache-control` header: a kept reply can arrive with a longer `max-age`
than the server gave it.

**Errors.** A 503 comes while the server refills its memory after a restart, when no reports have
arrived for over 90 seconds, or when the figures cannot be made. Follow "Errors" under Tasks H to L.

**What the figures are not.** They are about receivers in the field: they do not say that any station
will hear the operator or that a contact will be made. They are area and entity figures only: never a
callsign, a locator finer than the field, or a count. Stations removed from OSN at their request are
left out, as senders and as receivers, within about two minutes of the removal.

**What a program must not do with them.**

- Never key a radio, start a call or choose whom to answer from them (rule 1).
- Do not present them as the chance of a contact. They are not the score of Task B; do not combine
  them with it or put one in its place.
- Do not use them for CW or phone. They count FT8 and FT4, which are decoded from far weaker signals
  than CW or phone needs.

**Check.** Against a mock that answers the example with every time moved by the same amount, so that
`asOf` is the present: Italy on 15m shows as last heard about 19 minutes ago, by one receiver. With
the mock stopped after that reply, Italy on 15m is gone 7 minutes later and every line after 25.
Against one with an empty `entities`, nothing reads as "closed", "nobody" or "nothing heard". Against
one with `since` equal to `asOf`, the screen says that an entity can be missing.

### Task K. Show which bands are open between the operator's field and the others (optional)

**Goal.** A table or map that answers "which bands are open from here, to where, and are they
likely to be open in the next hour?": for one Maidenhead field, each other field and band, whether it was open in the last hour,
the chance it is open in the next, and how usual that is at this time of day. What "Tasks H to L.
Figures to show: what holds for all of them" says holds here too.

**Request.** `GET /v0/bands/now?field=EN`

- `field`: required. The first two letters of the operator's locator, A to R, in either case. A
  four-character locator is refused.
- There is no `band` parameter. One that is sent is ignored, and the reply holds every band all the
  same. Pick the bands to show in the program.

**Reply.** Status 200, about 45 KB for a busy field. Schema `schema/v0/bands-now-reply.schema.json`,
example `examples/v0/bands-now-reply.json`, of which this shows two regions. The values here are made
up.

```json
{"v":1,"asOf":1796904000,"nextAsOf":1796904900,"field":"EN","window":60,
 "regions":[
  {"field":"JO",
   "out":[{"band":"40m","open":false,"next":0.08,"usual":0,"days":7},
          {"band":"20m","open":true,"next":0.71,"usual":5,"days":7},
          {"band":"17m","open":false,"next":0.55,"usual":3,"days":7}],
   "in":[{"band":"20m","open":true,"next":0.82,"usual":6,"days":7}],
   "best":"20m","highest":"20m"},
  {"field":"QF",
   "out":[{"band":"20m","open":false,"next":0.03,"usual":1,"days":7}],
   "in":[],"best":null,"highest":null}],
 "floor":{"senders":5,"receivers":5,"share":0.5},
 "attribution":"(the credit line, as the server sends it)"}
```

- `v`: 1. `field`: the field asked for, in capitals. `window`: always 60, the minutes each figure
  covers. The reply does not name the mode: it is FT8 only. Say so beside the figures.
- `asOf`: when the 60 minutes that `open` covers ended, a quarter hour, in Unix seconds. `next` is for
  the 60 minutes from then. `nextAsOf`: when the next figures are due, 15 minutes later.
- `floor`: what a band must meet to be open, in one direction: at least `senders` different stations
  in the one field heard by at least `receivers` in the other, with no one station sending, or
  receiving, more than `share` of the reports.
- `regions`: one entry for each far field, in alphabetical order. The field asked for is a region too,
  for paths inside it. A field or a band that is not listed has no figures.
  - `field`: the two letters of the far field.
  - `out`: signals sent from the field asked for and heard in this one. `in`: signals sent from this
    one and heard in the field asked for. Each lists its bands from 160m to 6m, with the four figures
    below, and either can be empty.
  - `open`: whether the band met the floor in the 60 minutes before `asOf`. False means that it did
    not; a few stations may have got through all the same. Null when that hour is not a measure: the
    server's own record of the reports has a gap in it, or any 5 minutes of it held fewer than 5,000
    reports, all bands, FT8 and FT4 together.
  - `next`: the chance, from 0 to 1 in hundredths, that the band meets the floor in the 60 minutes
    from `asOf`. Null when `open` is null, and while the server lacks either of the two hours before,
    which the forecast reads. After runs the server missed that can last about 90 minutes. `open` can
    then be true or false beside a null `next`: show the one and no percentage.
  - `usual` and `days`: on how many earlier days the band was open in the same 60 minutes of the day
    as `open`, out of how many days measured, at most the last 28. Show both: "5 of 7 days".
  - `best`: of `out`, the band with the highest `next`, the higher band on a tie. Null when none
    reaches one half.
  - `highest`: the highest band open now in either direction, or null. It is the highest band heard,
    not a maximum usable frequency.
- `attribution`: the credit to show.

**Notices.** The server sends none. A program that tells the operator about an opening compares the
replies itself, against limits the operator sets. The notice informs the operator and does nothing
to the radio.

**Suggested words (advice).** "Open" and "not open in the last hour", never "closed": a band that
nobody is on is never open. "Chance that the band is open in the next hour", not "you will get
through". These figures are about stations in the two fields, not about the operator's own.

**Check.** In every mock reply here, move the times to the present: `asOf` is the latest quarter hour
and `nextAsOf` 15 minutes later. Against a mock that answers the reply above so moved, 20m to JO shows
open, 71% and "5 of 7 days", and 17m shows not open and 55%. With the example's own times, which are
long past, no figures appear. Against one where every `open` and `next` is null, the screen says "no
figures", and neither "closed" nor a percentage appears.

### Task L. Show a station's report card (optional)

**Goal.** How strongly one station is heard and how well it hears, band by band, against the middle
station of its area. It is made once a day from the last 7 full UTC days of FT8 and FT4 reports, for any
callsign in them, whether or not its operator takes part in OSN. What "Tasks H to L. Figures to show:
what holds for all of them" says holds here too.

**Request.** `GET /v0/stations/Q0TEST/card`, or for one band in full
`GET /v0/stations/Q0TEST/card?band=20m`

- The callsign is part of the path, in either case, 3 to 11 characters with a letter and a digit. The
  server uses its base form (section 2): `Q1DX/P` is read as `Q1DX`, and `call` in the reply says so.
  Write a slash as `%2F` (`Q1DX%2FP`). With a plain slash the address is unknown: a 404 in plain text.
- `band`: optional, one of the names listed in Task H, written exactly so. Any other is refused.
- Without `band`: the sending and hearing figures of every band. Use it for the first screen. With
  `band`: everything the server has for that band. Ask for it when the operator opens that band.

**One callsign, when somebody asks for it.** Ask when the operator opens a card: their own, or that of
a station they are looking at. Never ask in the background, for a list of stations or for each station
decoded. The terms forbid collecting cards in bulk (<https://openspotting.org/terms>, section 3). OSN
gives no list and no ranking of stations; do not build one.

**Reply.** Status 200, also for a station that has no card. Schema `schema/v0/card-reply.schema.json`,
examples `examples/v0/card-reply.json`, of which this shows three of its four entries, and with `band`
`examples/v0/card-band-reply.json`; a provisional card is `examples/v0/card-provisional-reply.json`.
The values are made up.

```json
{"v":1,"call":"Q1DX","status":"full","asOf":1796428800,"stale":false,"days":7,
 "bands":[
  {"mode":"FT8","band":"40m","sending":{"db":2.1,"pm":2.5,"pairHours":120},"hearing":null,
   "why":{"hearing":"not enough data"}},
  {"mode":"FT8","band":"20m","sending":{"db":2.1,"pm":2.5,"pairHours":120},
   "hearing":{"db":-0.4,"pm":2.5,"pairHours":120},"why":{}},
  {"mode":"FT8","band":"15m","sending":null,"hearing":null,
   "why":{"sending":"not enough data","hearing":"not enough data"},
   "early":{"db":-1.8,"pm":3.4,"pairHours":31,"receivers":22}}],
 "limits":["(short sentences, as the server sends them)"],
 "attribution":"(the credit line, as the server sends it)"}
```

- `v`: 1. `call`: the station's base callsign. `days`: always 7, the days the figures cover.
- `status`: see the table below. It is about the whole card, also when `band` is given.
- `asOf`: the end of the last full UTC day counted, in Unix seconds. On a card made between two daily
  runs, for a station the last run did not see (`provisional`, but it can also be `thin` or
  `withheld`), the end of the last quarter hour counted. Figures on such a card rest on reports that
  are not in a daily card yet. These can cover much less than 7 days, although `days` still says 7.
- `stale`: true when `asOf` is more than 36 hours old. The figures are still given. Say that they are
  out of date.
- `band`: the band asked for. Absent when none was.
- `bands`: one entry for each mode and band on which the station was reported or reported others, FT8
  first, then FT4, each from 160m to 6m. Several entries can have the same band: show the mode. It can
  be empty, and then there are no figures.
  - `sending`: how strongly the station is heard. `hearing`: how well it hears, from the reports it
    sends itself: a station that reports nothing has none. Each is null or a figure:
    - `db`: dB against the middle station of the station's area, its Maidenhead field, on that band
      and in that mode. 0 is that middle station, and a minus sign is below it.
    - `pm`: the ±, in dB. 8 in 10 stations stayed inside it from one week to the next. Null only on a
      provisional figure.
    - `pairHours`: how much the figure rests on: each hour in which one receiver reported one sender
      counts once. A daily figure needs at least 50.
    - `receivers`: only on a provisional figure, how many stations have heard it so far.
  - `early`: only for FT8, and absent when there is none (never null): an early sending figure, for a
    station heard by 15 or more receivers in 3 or more fields but without a full figure on the band.
    Either it had too few pair-hours in the last daily run, or that run did not see it. `db` is
    measured as in `sending`. `pm` is its own ±, always a number: of the early figures whose station
    had a full figure a week later, 8 in 10 were within it. `pairHours` and `receivers`: what it rests
    on.
    On a card made between two daily runs a band can have `sending` and `early` with the same `db`:
    show `early`, which has a ±.
  - `why`: for each part of this entry that is null, the reason as a short text, under the part's name.
  - `receivers`: only on a card made between two daily runs, how many stations have heard the station
    on this band so far, with or without a figure.
- `limits`: what the figures can and cannot say, as a list of sentences. `attribution`: the credit.

| `status` | What it means | Show |
| --- | --- | --- |
| `full` | The station has enough reports for a figure on some band. | The figures. All can still be null, when a daily check holds them back. |
| `provisional` | The last daily run did not see the station: it is new, it came back after a week or more without reports, or the run missed it. On some band, in one mode, 10 or more receivers have heard it so far, in reports that are not in a daily card yet. | The figures there are, marked "provisional": those in `early` with their ±, and those in `sending`, where the band has no `early`, with no ±. A later daily run replaces them. Without any: "Heard, but no figure yet." |
| `thin` | The station is known, but has too few reports for a full figure on any band. Or the last daily run did not see it, and on no band have 10 receivers heard it in one mode so far. | The early figures there are. Without any: "Heard, but not enough for a figure yet." |
| `withheld` | The card is withheld at the station's request. `bands` is empty. | That it is withheld at the station's request. |
| `none` | The daily run did not see the station in its 7 days. `bands` is empty. | That there is no card for the station. |

None of the five is an error.

**One band in full.** With `band`, each entry holds these parts too. Each can be null, with its reason
in `why`.

- `balance`: `db`, sending less hearing, and its own `pm`. Above 0, the station is heard better than it
  hears, against its area; below 0, it hears better than it is heard.
- `direction`: `db`, a list of eight figures for the bearings N, NE, E, SE, S, SW, W and NW from the
  station, in dB against its own sending figure. A null among them is a bearing with too few reports.
- `pattern`: `best` and `worst`, the names of two of those bearings, and `spread`, the dB between them;
  or the text `no clear pattern` when they differ by less than 6 dB.
- `dayNight`: `db`, how well the station hears by day less how well it hears by night.
- `worstHours`: `worst`, the UTC hour (0 to 23) in which it hears worst, and `swing`, the dB from there
  to its best hour. Null when the swing is under 6 dB.
- `reach`: `receivers`, how many different stations heard it, and `far`, how many of them 3,000 km or
  more away. `area` holds the same two for the area's middle station.
- `middleHalf`: for `sending` and for `hearing`, the two figures between which the middle half of the
  area's stations lie, or null when the area has too few stations.
- `weekly`: `weeks`, up to 26 of them, oldest first, each with `to`, the end of its 7 days in Unix
  seconds, and that week's `sending` and `hearing` in dB, or null. `changed` says for each of the two
  whether the last week in the list differs from the one before it by 3 dB or more. It is also `false`
  when either of those two weeks has no figure, so `false` does not mean "no change".

**What must be shown.**

- A null part is not 0 dB, which is a real figure: the area's middle station. Leave the part out, or
  show "not shown" and the text from `why`. Every day the server checks the figures against the next
  day's reports, and holds a part back on every card when its check fails. So any part can be null on
  any day.
- That a figure from `early` is an early one, with its ±. A high early figure tends to come down.
- The ± beside every figure that has one. Do not call a figure good or bad, by word or colour, when it
  is nearer to 0 than its ±.
- Every sentence in `limits`, and the `attribution`, exactly as sent, on the same screen.

**What the figures are not.** They say nothing about contacts and nothing about hardware: never "your
antenna is bad". They are relative to an area, so two stations in different fields cannot be compared
by them.

**When to ask.** When the operator opens the card. After that the program may ask again while the card
is on the screen, at most once an hour, or every 15 minutes while `status` is `provisional`, when new
figures come that often. It need not: asking again only when the operator presses for it is just as good.

A program or server may send the `asOf` of the reply it holds for the same address, `band` included, in
double quotes as the `If-None-Match` header (`If-None-Match: "1796428800"`). It gets a 304 with no body
while no newer figures are out. Never send the `asOf` of another address: the card without `band` and
the card of one band have the same `asOf`, so a 304 would confirm a reply the program does not hold.
The `ETag` of a compressed reply has `W/` in front. Sent back like that, it gets a 304 too. The `ETag`
of a reply whose `stale` is true ends in `-stale`: the form made from `asOf` then gets the whole reply. A page in a browser leaves the header out: the preflight does not allow it.

**Errors.** 400 when the callsign or the band cannot be read. 503 when the server has no cards at all.
Both carry `why` and nothing else; a 404 (an unknown address) or a 405 (a method other than `GET`) is
plain text. Go by the status: `why` is only for display, and the body may be missing. The waits are
those of "Errors" under Tasks H to L.

**What the request leaves behind,** for the program's own text to the operator. The callsign asked about
may be the operator's or somebody else's.

- OSN's server stores nothing about who asked: no record, no count and no marker of the address.
- Cloudflare, which hosts the server, keeps each request in its logs for up to seven days: the address
  asked for with the callsign in it, the internet address it came from, the program's `User-Agent`, the
  name of the network and the rough place Cloudflare works out from the internet address, including the
  country, region, city, postal code, approximate coordinates and time zone. Whoever runs the server can read those logs.
- The reply is kept at Cloudflare's edge under the callsign and band asked for, without the asker, for
  up to an hour, or 5 minutes for a station with no daily card.

Two more requests go with the cards, and neither is needed to show one. `GET /v0/cards/check` gives the
results of the daily checks (`schema/v0/cards-check-reply.schema.json`), and
`GET /v0/stations/{call}/at/{other}` the report one station can expect at another
(`schema/v0/card-at-reply.schema.json`).

**Check.** By hand, ask the live server only about `Q0TEST`, which answers `none`. Test the rest against
a mock. One that answers `examples/v0/card-reply.json`: FT8 on 20m shows sending +2.1 dB ± 2.5 and
hearing -0.4 dB ± 2.5; on 40m hearing shows "not enough data" and no number; 15m shows the early
figure -1.8 dB ± 3.4, marked early; the FT4 figures stand apart from the FT8 ones; every sentence of
`limits` is there. The file's `asOf` is long past, but `stale` is false, and `stale` is what counts.
With `stale` true, the screen says that the figures are out of date. With `status` `provisional`, a
figure in `sending` with `pm` null shows no ±, and one in `early` shows its own. With `thin`,
`withheld` and `none`, each its own words, and no error.

## 3. Acceptance checklist

The developer, or the agent, ticks each item. Each can be shown to be true or false. A program with
only some of Tasks H to L ticks items 1 to 4 and 25 to 28.

1. No code path added for OSN keys the radio, queues a transmission or changes a transmit setting.
   Show this by searching the change for the program's transmit calls.
2. Fresh install, network capture on: no request to `api.openspotting.org` before the operator has
   seen the text of Task F and accepted or switched OSN on.
3. That text covers all seven points of Task F and links to `https://openspotting.org/your-data`. In a
   program with only some of Tasks H to L, it covers what "The operator decides" lists there, link included.
4. With every OSN switch off: no request to OSN in ten minutes of decoding, and no record written.
5. All 26 files in `examples/v0/cases/` pass. A program that uses `osn-outcome` instead shows that
   `cargo test -p osn-outcome` passes at the commit it depends on.
6. A batch of records the program itself produced, under `Q0TEST`, sent to `POST /v0/check`, answers
   200 with `"refused": []`.
7. `me` in every record and `grid` in every score request has exactly four characters, whatever the
   settings hold. Six characters go out only in a station description the operator chose to give.
8. `call` in every request is the callsign from the program's settings. No release build can send
   `Q0TEST` or any fixed callsign.
9. Every `POST` carries `app` as `name/version`, and `User-Agent` equals it.
10. Score requests: at most one in 60 seconds, plus at most one early request for each station the
    operator starts calling, never within 20 seconds of the one before; none when there is nothing decoded, when the mode is
    not FT8 or FT4, or when the band is unknown. `keep` is true exactly while record sending is on.
    Every `snr` in one is a whole number from a decode of that station on that band and mode at
    most 300 seconds old. Each names the band and mode the radio is on.
11. With a mock answering `show: false` and a number in `p`: that number appears nowhere in the
    interface, the queue view and any second device included, and the station looks the same as
    one with `p: null`.
12. The attribution text from the reply is visible wherever a score is.
13. With the mock stopped: the score waits are 120, 240, 480, 600, 600 seconds; no dialog appears;
    calls made then write no record.
14. A mock 429 with `Retry-After: 900`: no request of that kind for 900 seconds.
15. A mock 200 for a batch: every record in it, the refused ones included, is never posted again.
16. A mock 429 for a batch: the records refused with `limit:` stay in the queue.
17. No reply for a batch: it stays, and the next try is 300 seconds later.
18. The operator can read the queue and delete it, and a deleted record is not sent.
19. A logged contact is in a record only if the operator transmitted to that station at least twice.
    The logbook itself is never read out or uploaded.
20. Tell OSN the first version built on `osn-outcome` 0.2.0 (email or GitHub issue).
21. With a mock answering several shown scores: no count, average or other figure made from them
    appears, no list is sorted by score or has its ties broken by score, and a number's colour and
    wording do not change with its value.
22. A shown score triggers no sound, pop-up or notification.
23. A score held for FT8 on one band does not appear on an FT4 row, on another band, or on a CW or
    phone screen, and disappears with anything made from it once its `ttl` has passed. No log
    entry or export holds a score.
24. A second screen or device, if the program has one, receives only scores whose `shown` is true,
    makes no OSN request of its own, and shows the attribution text.
25. Tasks H to L, if built: no request with their switch off, or while the figures are off the screen
    (Tasks H to K: for more than 90 seconds) and no notice the operator set up needs them (Tasks J
    and L: no notice); no second request for the same
    square or field and band sooner than the table in "When to ask" allows (Task J: `nextAsOf`, and 60
    seconds after the last request), or for the same card and band within the hour (15
    minutes when provisional), unless the last one failed; the operator is told that the square or field
    and the band are sent, that a report card's request sends the callsign it is about and, if `offset`
    is used, the figure from the card. If `offset` is used: no figure from a card more than 12 days old,
    counted from its `asOf`, and no `offset=none` later than 15 minutes after the reply with the `status`
    `none`. A site or server with many users: one kept copy of each reply serves them all, and only
    places its users ask about are fetched, never every area on a timer.
26. Tasks H to L, if built: the attribution, the modes and the time of the figures are beside them.
    With a mock answering null figures, an empty `fields`, `entities`, `regions` or `bands`,
    `"measured": false` or 503, no percentage appears and nothing reads as "0%", "0 dB", "closed",
    "nobody" or "nothing heard".
27. Tasks H to L, if built: no wording calls a figure the chance of a contact, and no code path
    leads from a figure to the transmitter or to the choice of a station to call.
28. Task L, if built: each of the five `status` values has its own words and none is shown as an
    error; every figure has its ± where `pm` is not null; the reason from `why` and every sentence of
    `limits` are shown as sent; `stale` true is said; and no code path asks for a card that nobody
    opened.

## 4. Facts an agent tends to get wrong

- **Callsigns are plain and in capitals.** `q0test` is refused. Send `Q0TEST`, not `Q0TEST/P`: the
  server accepts a suffix or prefix on `call` but stores the plain form, its base (section 2).
  `Q1DX/P` and `Q1DX` are one station, so send `dx` plain too.
- **The server decides what a callsign is.** Do not refuse a callsign by a rule stricter than the
  server's (section 2): special-event callsigns may have a long suffix or several digits, and a
  prefix of three characters is allowed. A program may check the operator's `call` by the server's
  rule before sending and tell the operator that the network needs an amateur callsign. When the
  server refuses `call`, stop sending under it and say why; asking again each minute gets the same
  answer.
- **`t` is in whole seconds, UTC.** A time in milliseconds is refused as `t: in the future`. Keep
  the computer's clock right: the server compares `t` with its own clock.
- **A 200 does not mean every record was taken.** Read `refused`. It names one fault per record.
- **`accepted` does not mean newly stored.** An exact repeat is accepted, stored once, and counted
  against the hourly allowance. So is every record sent to `/v0/check`, against its own allowance.
- **Limits count by the clock hour**, not over the last 60 minutes. `Retry-After` is the number of
  seconds until the next hour starts. A web page can read that header
  (api-changes.json rev 17). Every program at one
  internet address shares the address's limits.
- **Scores are withheld today.** Every `p` is null and every `show` is false. That is not an error.
  `p` runs from 0 to 1, not 0 to 100. A number in `p` with `show: false` means: hold it, put it in
  the record with `shown: false`, never display it.
- **`me` means two things.** In a score reply it is always null. In a record it is the operator's
  locator, exactly four characters: `EN52wa` is refused. `grid` in a score request accepts six, but
  send four.
- **Band names** are written so: `160m`, `80m`, `60m`, `40m`, `30m`, `20m`, `17m`, `15m`, `12m`,
  `10m`, `6m`, `4m`, `2m`, `1.25m`, `70cm`, `23cm`. Not `20M`, `20 m` or `14MHz`. The server takes
  any 1 to 8 characters, but an unknown name is never scored and is counted as "other".
- **Only FT8 and FT4.** Any other mode is refused. Make no record and no score request for it.
- **The 30-minute rule.** Transmissions to the same station between 10 and 30 minutes after the
  first are not counted and do not start a new attempt.
- **A 73 does not settle a record.** It waits until 15 minutes after the first transmission for the
  log entry, unless the log entry comes first. The log time that counts is when the contact ended,
  not when the operator confirmed the entry.
- **Send every kept record.** A failed call (`ok: false`) matters as much as a contact. A record
  with `init` of `cq` is still sent. There is no stop at 100 records.
- **One transmission is not a record**, and the 180-second rule counts from the score request to the
  first transmission. That request must be for the same band and mode, and name the station called.
- **Strict in small things.** `keep` is required in every score request. `antenna.note` is required
  when `antenna` is given. An unknown key is refused everywhere, so add no field "for later".
  `/v0/station` answers 204 with no body. A wrong method is 405 and an unknown path 404, both in
  plain text.

- **A chance is 0 to 1, not a percentage.** `next` and `chance` of 0.71 are 71%. A figure on a report
  card is in dB, not a percentage.
- **`GET /v0/bands/now` gives every band.** It has no `band` parameter and does not complain about one.
  The band is written in each entry of `out` and `in`.
- **Null is not false and not 0.** `open` false is a measured hour in which the band was not open; `open`
  null is an hour that was not measured. `sending` null is no figure; `sending.db` of 0 is the area's
  middle station.
- **A report card answers 200 for every callsign.** Read `status`, not the HTTP status, to learn
  whether there is a card.

## 5. Where to look

Paths in this file are paths in the public repository,
<https://github.com/kd9taw/open-spotting-network>. Raw files are under
`https://raw.githubusercontent.com/kd9taw/open-spotting-network/main/`.

| What | Where |
| --- | --- |
| The pages for developers | <https://openspotting.org/developers>, and `/developers/api`, `/developers/records`, `/developers/testing` |
| What the server keeps, and removal | <https://openspotting.org/your-data> |
| The record of changes, and a short reference for AI tools | `api-changes.json`, `llms.txt` |
| JSON Schemas (draft 2020-12) | `schema/v0/` |
| Worked requests and replies | `examples/v0/`, explained in `examples/v0/README.md` |
| The 26 rule cases | `examples/v0/cases/` |
| The shared rules library | `crates/osn-outcome`, and `crates/osn-wsjtx` for WSJT-X's UDP messages |
| A complete client to read | `companion/src-tauri/src/` (`core.rs`, `score.rs`, `outbox.rs`). |
| The server's own checks | `src/intake.ts`, `src/index.ts` |
| The public totals by program | `GET /v0/programs` |
| The hourly hash chain over the records Gate 0 is read from (hashes only), and its copy | `GET /v0/fingerprints`, `fingerprints/v0.jsonl`; a version's read is checked by `tools/verify-read.mjs` |
