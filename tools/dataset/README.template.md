# Open Spotting Network: open dataset, {{TITLE}}

## What this is

Counts of which amateur radio FT8 and FT4 signals were heard where, hour by hour, band by
band, between large areas of the world, with the forecasts the Open Spotting Network issued
and what then happened. It is made from reception reports that thousands of stations send to
PSK Reporter. It holds no callsign, no locator finer than a field, and no single report.

- Period: {{PERIOD}}. One issue covers one UTC month.
- All times are UTC. `hour` and `issued` are Unix seconds (seconds since 1970-01-01 00:00 UTC).
- An **area** is a Maidenhead field: the first two letters of a grid locator, 20 degrees of
  longitude by 10 of latitude. `JO` is central Europe, `FN` the north-east of North America.
  `from` is where the sender was, `to` where the receiver was. The direction matters.
- Bands are named by wavelength (`20m`). A band name outside the usual list is `other`, in `hourly` only.

## The files

| File | One row is | Starts (UTC) | Rows |
| --- | --- | --- | --- |
| `hourly_{{MONTH}}.csv.gz` | one UTC hour, band, mode and pair of areas in which enough stations were heard | {{FROM_hourly}} | {{ROWS_hourly}} |
| `ledger_{{MONTH}}.csv.gz` | one UTC hour, band, mode and pair of areas that could be measured, marked open or not | {{FROM_ledger}} | {{ROWS_ledger}} |
| `reliability_{{MONTH}}.csv.gz` | one band, mode, pair of areas and hour of the day: on how many days it was open, of how many measured | {{FROM_reliability}} | {{ROWS_reliability}} |
| `forecast_bands_{{MONTH}}.csv.gz` | one forecast as issued: a time, band and pair of areas, the chance given that it would be open in the next hour, and whether it then was | {{FROM_forecast_bands}} | {{ROWS_forecast_bands}} |
| `coverage_{{MONTH}}.csv` | one UTC hour: whether our copy of the feed was complete | {{FROM_coverage}} | {{ROWS_coverage}} |
| `spacewx_{{MONTH}}.csv` | one space weather reading from NOAA | {{FROM_spacewx}} | {{ROWS_spacewx}} |

All are plain CSV with a header line; the larger ones are gzipped.

### hourly

`v` (rule version, 1), `hour`, `band`, `mode` (`FT8` or `FT4`), `from`, `to`, then:

- `reports`: reception reports in the cell. PSK Reporter's feed passes on a given receiver's
  report of a given sender about once in 20 minutes, so this is not a count of decodes.
- `senders`, `receivers`: distinct stations sending and receiving. Several receivers of one
  operator (`-1`, `-2` suffixes) and portable forms (`/P`) count as one station.
- `pairs`: distinct sender and receiver pairs.
- `mutual`: of those pairs, how many were also reported the other way round in the same hour,
  band and mode, in a published cell.
- `snr10`, `snr50`, `snr90`: the 10th, 50th and 90th percentile of the reported signal-to-noise
  ratio, in dB as the receiving program gives it (in 2.5 kHz for these modes), nearest rank.

A row with `from` and `to` both `*` is the whole world for that hour, band and mode,
including reports that had no usable locator. Leave these rows out when you add up cells.

**What is left out, on purpose.** A cell is published only if it has at least 5 senders and
at least 5 receivers, and no single sender or receiver made more than half its reports. A
world row is left out if what remains outside the published cells would fail the same test.
So a missing row does not say why: nothing heard, too few stations, one station making most of
the reports, or our copy of the feed broken (see `coverage`). Never read it as "nothing was
heard". This month {{SHARE}} of all reports fall in published cells.

### ledger

`v` (rule version, 2), `hour`, `band`, `mode`, `from`, `to`, `open`.

A row exists only where both ends were active in that hour, on that band and mode: 5 or more
stations of the sending area were heard in one single area (any one, their own included), and
5 or more stations of the receiving area heard one single area. Five senders spread over
several receiving areas do not count. `open` is 1 when the pair's own cell passed the rule above, else 0.

`from` and `to` can be the same area. Paths within one area have a single row, covering both
directions, and a station that both sent and received counts on both sides. The row includes
stations close to each other, heard without any help from the ionosphere, which is one reason it is
open far more often than a row between two areas: count the two kinds apart. The same holds in
`hourly`, `reliability` and `forecast_bands`.

`open` has three states, and they are different:

- `open` = 1: heard, by enough stations.
- `open` = 0: both ends were active and the pair did not pass the rule. Measured, not open. It
  can still have been heard by a few stations, or mostly by one: it does not mean "nothing heard".
- no row: no measure. Never read this as closed.

Before you count, drop the hours with `full` = 0 in `coverage`: there `open` = 0 may only mean that
our copy of the feed was broken.

Use the ledger, not `hourly`, to count how often a path was open: `hourly` holds only the open
cells, so a count made from it reads too high.

### reliability

`v`, `month`, `band`, `mode`, `from`, `to`, `utc_hour` (0 to 23), `measured_days`, `open_days`,
`low90`, `high90` (a 90% Wilson range for the share of days, 0 to 1). Counted from the ledger,
using only hours marked `full` in `coverage`. With few days the range is wide: 10 of 10 only
means "at least about 79% of days".

### forecast_bands

`v`, `issued`, `band`, `from`, `to`, `measured`, `open_now`, `next`, `usual_days`,
`measured_days`, `then_open`. {{FORECASTS_FROM}}

Every 15 minutes the server issues, for FT8 on 160 m to 6 m, per band and pair of areas: whether
the pair was open in the 60 minutes ending at `issued` (`open_now`), the chance it will be open in
the 60 minutes after (`next`, 0 to 1), and on how many earlier days (at most 28) it was open in the
same 60 minutes ending at this time of day (`usual_days` of `measured_days`): the hour before
`issued`, not the hour `next` is about. These are the figures exactly as issued; they are also
fingerprinted daily. `measured` is 1 when our copy of the feed was whole for the 60 minutes ending
at `issued`, by the rule `full` uses; when it is 0, `open_now` and `next` are empty. `next` alone is
empty when an earlier hour the forecast needs is missing.

The pairs with a row are a fixed list, those the forecast's model was fitted on, and any other pair
open at `issued`. A pair without a row was not forecast. {{UNLISTED}}

The chance is worked out from all the stations counted, also in pairs under the floor of 5, so a
chance can hint at activity too small to be published; it names no station and gives no count.

`then_open` is what the server itself said 60 minutes later about those
60 minutes: 1, 0, or empty when that later hour was not a full measure or no forecast was kept for
it. The windows here go by the time a report reached us and run to any quarter hour; `hourly` and `ledger` go by the
time the receiver heard the signal and run on the clock hour. The two agree closely but not
exactly.

### coverage

`hour`, `capture_rows` (our copy stores one batch about every 30 s, so 120 is a full hour),
`longest_hole_s`, `quietest_300s` (the fewest reports that reached us in any 300 s of the
hour, all bands together), `reports_received` (by the time they reached us, so not the same
number as `reports` in `hourly`), `full`. `full` is 1 when no hole is longer than 300 s and no
300 s held under 5,000 reports. An hour that is not full is in `hourly` and `ledger` with
what was received, which can be no row at all, and is left out of `reliability`; treat its counts
as too low.

### spacewx

`time`, `quantity`, `value`, `unit`, `note`. `kp`: NOAA's estimated planetary K index, one per
3 hours. `xray_long_peak`: the highest one-minute GOES X-ray flux (0.1 to 0.8 nm) in the hour,
W/m2, rounded to four significant digits. They come from hourly copies of NOAA's files, up to 12
hours after the month's end; where the copies differ, the last one's value is kept. Later
corrections by NOAA are not taken in; for science use NOAA's own archive.

## Known gaps and limits

- **It measures the crowd as well as the path.** "Open" means enough FT8 or FT4 stations
  were on the air at both ends, and enough of those in the first area were heard in the second. Between
  two areas, the other direction is a row of its own. A band nobody was using is "no measure".
{{GAPS}}
- **Within one area, "open" can mean local.** An area is about 1,100 km from south to north and up
  to 2,200 km from west to east, and its row does not tell stations in the same town from a path by
  the ionosphere. This matters most on 10 m and the shorter bands.
- Receivers' clocks are trusted. A report is counted in the hour its receiver gave.
- Reports that reached us more than 10 minutes after their hour ended are left out (about 0.01%
  on a whole day).
- Signal reports of the two modes are not comparable with each other.

## Three worked questions, with this month's answers

**1. When was 20 m open from central Europe to the north-east of North America?**
Take `reliability` rows with `band` = `20m`, `mode` = `FT8`, `from` = `JO`, `to` = `FN`. {{Q1}}
For one day, take the same pair's rows in `ledger`; an hour with no row is no measure.

**2. How strong were those signals?**
Take `hourly` rows for the same band, mode and areas. {{Q2}}

**3. How good was the next-hour forecast?**
In `forecast_bands`, take rows where `next` and `then_open` are both filled, and average
(`next` - `then_open`) squared (the Brier score; lower is better). {{Q3}}

## Licence and credit

Each table has its own licence, named in its entry in `manifest.json` and in the index.

**`hourly`, `ledger`, `reliability`, `forecast_bands` and `coverage`** were made by the Open Spotting
Network and are licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Please credit:

> Data from the Open Spotting Network (openspotting.org). Data from PSK Reporter by Philip
> Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE.

The reception reports behind these tables are PSK Reporter's; no report is republished here.

**`spacewx`** is data of the NOAA Space Weather Prediction Center, in the public domain: it is not
subject to copyright protection, and CC BY 4.0 does not cover it. NOAA's own terms:
https://www.weather.gov/disclaimer . Please credit the NOAA Space Weather Prediction Center. The Kp
values are as NOAA gave them; the hourly X-ray peaks were picked from NOAA's one-minute values, and
rounded to four significant digits, by the Open Spotting Network. This is not official NOAA
material, and NOAA does not endorse this dataset.

To cite this version, copy the line `cite` of its entry in https://data.openspotting.org/index.json: it
gives the date of publication and the SHA-256 of `SHA256SUMS`, which cannot stand in a file that
`SHA256SUMS` itself lists.

## Versions and checking a download

This folder's address, {{BASE}} , never changes and its files are never changed. `SHA256SUMS` lists every
file: `sha256sum -c SHA256SUMS` checks a download. The same list is kept in the public code
repository, as a second witness:
https://github.com/kd9taw/open-spotting-network/blob/main/datasets/{{MONTH}}/v{{VERSION}}/SHA256SUMS

A correction is published as a new version
beside this one, with the reason in its `CHANGES.md`; https://data.openspotting.org/index.json
says which version of each month is current, and https://openspotting.org/data shows the
same for people. There is no DOI. You may keep and share copies, each table under its own licence.

Contact: KD9TAW, hello@openspotting.org. Tell us what you found.
