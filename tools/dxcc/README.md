# The DXCC next-hour model

How `src/dxcc-model.json`, `test/dxcc-golden.json` and `src/dxcc-entities.json` were made,
with the server's own tally and inputs (`src/dxcc.ts`). Paths are arguments; nothing here
reaches a server.

1. `node replay.mjs <repo> <capture dir> <cache> <fromMs> <toMs>`: each hour's counts, as the
   cron stores them, for the hours ending in (from, to] (run several ranges side by side).
2. `node --max-old-space-size=16000 features.mjs <repo> <cache> <cutMs>`: the rows, one per
   hour and known cell whose inputs the server would compute, every field.
3. `python check.py <cache> <cut ISO> 60`: fits LightGBM before the cut on the 60 busiest
   fields, judges the hours after it against the study's four simple forecasts; prints PASS
   or FAIL for the 60 fields, and for the other fields apart.
4. `python convert.py <cache> <cut ISO> src/dxcc-model.json test/dxcc-golden.json`.
5. `node entities.mjs <enumerations_dxcc_entity_code.csv> src/dxcc-entities.json`: the names,
   from the ADIF 3.1.8 export (https://adif.org.uk/318/resources, read 2026-12-15).

Needs Python with numpy, pandas, scikit-learn and lightgbm 4.7.

The model of 2026-12-15: capture of 4 Dec 07:34Z to 14 Dec 23:45Z, cut 12 Dec 00Z, 400 trees,
fitted on 4 M rows sampled from 10.0 M (159 hours, the 60 busiest fields: 98.6% of
receiver-band-hours before the cut). Judged on 71 hours after the cut:

| | 60 busiest fields | other fields | area-rare rows (60 fields) |
|---|---|---|---|
| cell-hours | 5,027,524 | 2,314,576 | 888,815 |
| share heard | 0.1569 | 0.0495 | 0.0215 |
| Brier, best simple forecast (logistic of 3) | 0.05619 | 0.02984 | 0.01743 |
| Brier, model | 0.05074 | 0.02759 | 0.01626 |
| edge | 9.69% | 7.55% | 6.67% |
| one-sided 5% bound, entities / areas | 9.24% / 9.43% | 7.24% / 7.18% | 5.80% / 6.26% |
| worst said-against-happened by tenth | 0.017 | 0.013 | 0.021 |
| verdict | PASS | FAIL: next stays null there | printed only |

Bars (as designed): edge at least 8.0%, both bounds at least 7.5%, within 0.04 in each tenth,
at least 48 hours and 3 M cell-hours (100,000 for the other fields).

## Memory and time

`node heap-check.mjs <repo> <capture dir> <first quarter ISO> <runs> <bound MB> [hours dir]`
runs the cron's runs in workerd under a heap cap and fails if one runs out of memory; with an
hours dir (replay.mjs's output) the bucket starts with those hours, as after 7 days of running.
`heap-check.test.ts` runs it in the tests on made-up data busier than the real busiest.

Measured on the real capture, 64 MB cap, every run passed (CPU is workerd's own):

- From a fresh bucket at the busiest hours (6 Dec 14:00Z on), QUARTERS_PER_RUN 9: 24 runs,
  CPU 3.9 to 8.8 s while earlier hours are built (8.8 s the hourly run that first gives
  chances), under 1.1 s after. Chances from run 13, the hour 3 hours after the start. At 5
  quarters a run: 2.7 to 4.9 s, chances later.
- With 224 hours held (13 Dec 15:00Z, 103,162 known cells): the hourly run 2.3 to 2.7 s, 70,700
  cells given a chance; the other runs 0.9 to 1.1 s.
- Storage: an hourly file about 0.19 MB (43 MB for 224 hours, so about 160 MB for 35 days);
  the state 1.5 MB; 145 field documents an hour, 0.9 MB in all, the largest 28 kB.
- R2 writes: about 145 field documents and 10 other files an hour, some 115,000 Class A
  operations a month. The R2 price page was not re-read for this.

## The pass behind GET /v0/dxcc/heard

`node heard-check.mjs <repo> <capture dir> <end ISO> <bound MB>` fills the feed bridge's memory
(`src/band-store.ts`) with 30 minutes of capture in workerd and measures the pass that makes
every field's figures, and what it does to score requests in the same isolate. Measured
2026-12-15 on the real busiest 30 minutes (to 6 Dec 16:30Z: 1,190,120 spots), 64 MB cap:

- A pass: 25 ms of CPU (the first 41 ms), 13,161 entity-and-band cells in 104 fields; 62 ms (the
  first 97 ms) with the machine busy with other work. 100 passes in a row left resident memory
  where it was, and the heap peaked no higher than while the memory was filled. The bridge makes
  at most one a minute, whatever is asked and by how many.
- It does not yield, so a score request that comes during one waits for it. One asked every 5 ms (the
  quieter run):

| Beside the score requests | Median | 99% | Longest |
| --- | --- | --- | --- |
| nothing | 0.8 ms | 1.6 ms | 7.5 ms |
| a pass every second (60 times the real rate) | 0.8 ms | 25 ms | 43 ms |
| a batch taken every second (30 times the real rate), as the bridge always has | 0.9 ms | 121 ms | 150 ms |
