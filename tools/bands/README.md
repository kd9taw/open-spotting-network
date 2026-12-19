# The bands-now model

How `src/bands-model.json` and `test/bands-golden.json` were made, with the server's own
aggregator and features (`src/bands.ts`). Paths are arguments; nothing here reaches a server.

1. `node replay.mjs <repo> <capture dir> <cache> <fromMs> <toMs>`: window figures for each
   quarter end (run several ranges side by side; each re-tallies the three quarters before).
2. `node features.mjs <repo> <cache> <cutMs>`: the rows, one per decision and known cell.
3. `python check.py <cache> <cut quarter index since 2026-12-04T00Z>`: fits LightGBM before
   the cut, judges after it at each quarter phase against the baselines; prints PASS or FAIL.
4. `python convert.py <cache> <cut ISO> src/bands-model.json test/bands-golden.json`.

The model of 2026-12-11: capture of 4 Dec 16Z to 12 Dec 03:45Z, cut 10 Dec 00Z, 269 trees,
13,379 cells. Edge over the best baseline 20.3%, 20.6%, 20.7%, 20.4% at :00, :15, :30, :45
(field-pair bootstrap 2.5% bounds 19.6% to 20.1%); said against happened within 2.2 points.
Needs Python with numpy, pandas, scikit-learn and lightgbm 4.7.

`node heap-check.mjs <repo> <capture dir> <first run ISO> <runs> <bound MB>` runs the Worker's
own scheduled handler, loaded as the Worker is, from a fresh bucket in workerd under a heap cap
and fails if a run runs out of memory.
`heap-check.test.ts` runs it in the tests on a made-up capture as busy as the busiest
quarters. On the real capture (measured 2026-12-15, with the DXCC trees a Text module of their
own as `wrangler.jsonc` ships them): from 2026-12-13T16:30Z, 10 runs pass under 48 MB; from
2026-12-06T16:30Z, the first run holds 45 to 46 MB after a full collection and runs out under
48 MB in 8 attempts of 8 (the tree before the Text module, 5 of 6), so 48 MB is not a bound
there. Under 64 MB every run passes from either start, also with every model held, but only
from a fresh bucket. Those figures are the code's before the same day's lighter run (below).

`PUT_LOG=<file>` lists what the runs store, in order, by hash: two trees' lists over the same
capture compare with `cmp`. `test/bands-same.test.ts` holds what is stored and replied to a
record made before the lighter run.

The growth check (since 2026-12-15): `hourly-memory.test.ts` runs both crons' runs (this
folder's heap-check and `tools/dxcc/heap-check.mjs`), every model held, on a made-up hour
about 1.5 times the real busiest (quarters to 6 Dec 16:30Z: up to 597,230 spots, 4,509
senders, 5,756 receivers, 8,358 cells a quarter), and fails if a run runs out of memory under
a 64 MB cap, the bound (the isolate has 128 MB in all). The runs are in steady state
(`STEADY=1`), as on a server that has run all along: every window the bands runs read is in
the bucket, so the model gives every cell a next figure, and the DXCC run on the clock hour
makes its hour and the chances. From a fresh bucket the bands runs give none, and need less
memory.

The lighter run (2026-12-15): a run holds its quarters as they are stored, merges the hour a
cell at a time, and lets the quarters go before it reads the earlier windows, one after another;
of the 32 read only for whether a cell was open it holds the open cells. Measured that day,
steady state, every model held, three bands runs a try, three tries a cap. Every earlier window
is seeded as heavy as the run's own busiest hour, so the figures lean high:

| Smallest cap that passes | Before | Now |
| --- | --- | --- |
| the real busiest hour | 66 MB (64 ran out, 1 of 3) | 34 MB (32 ran out, 3 of 3) |
| the made-up 1.5 times hour | 100 MB (96 ran out, 3 of 3) | 50 MB (48 ran out, 3 of 3) |

Under 64 MB the 1.5 times hour passed 10 of 10. The DXCC runs pass at 32 MB on either hour.

What the 64 MB check catches: a run that holds its quarters while it reads the earlier windows
runs out. What it does not: a run that again holds those 32 windows whole, closed cells
included, still passes.

The cap limits V8's old space only. The total heap also holds the young generation and what is
not yet collected, so it can peak above the cap, and a pass does not by itself prove that a run
fits the isolate's 128 MB. The peaks `heap-check.mjs` prints are of the total heap: the most in
use before any collection in a run, from V8's `--trace-gc`. Before and after the lighter run,
measured the same way (steady state, every model held, three tries of three runs; how far the
heap grows depends on the cap):

| Total heap peaks | Before, 112 MB cap | Now, 112 MB cap | Now, 64 MB cap |
| --- | --- | --- | --- |
| the real busiest hour | 89 to 121 MB | 80 to 106 MB | 74 to 81 MB |
| the made-up 1.5 times hour | 109 to 133 MB | 105 to 122 MB | 86 to 93 MB |

Other runs of the code before, on the 1.5 times hour under 112 MB, peaked at 128 to 135 MB.

## The reduced forecasts

After an outage the bucket lacks some of yesterday's windows (ending 22, 23 and 24 hours before the
run), and the models of bands/now, reach and dxcc/next read them. `src/*-reduced-model.json.gz` are the
same three fits (here, `tools/dxcc/`, `tools/reach/`), on the same days to the same cuts with the same
settings, with every input made from yesterday's windows set to 0 and those windows left out of the
day shares. The server uses them, and marks the reply `"reduced": true`, only when one of those windows
is missing. `test/reduced-models.test.ts` checks that no tree reads yesterday.

Checked on days kept out of the fit, up to 19 December 2026, by Brier skill: how much smaller the
mean squared error is than a simple forecast's. Two simple forecasts, both logistic curves that use
nothing from yesterday; the first is the harder to beat, so it is the one to quote:

| | skill over the stronger simple forecast | skill over the plainer one | full model over the plainer one |
|---|---|---|---|
| bands | **+14.4%** (12.5 to 16.3) | +25.8% (24.3 to 27.2) | +29.2% |
| reach, no offset | **+2.3%** (1.9 to 2.8) | +3.2% (2.8 to 3.7) | +3.7% |
| reach, with an offset | **+12.2%** (11.7 to 12.7) | +12.9% (12.0 to 13.7) | +13.3% |
| DXCC | **+5.8%** (5.0 to 6.5) | +7.6% (6.8 to 8.3) | +10.5% |

What each simple forecast uses:

| | the plainer one | the stronger one uses these too |
|---|---|---|
| bands | open in the last hour; open at the same hour two days before; the share of earlier days it was open | senders, receivers and the smaller of the two in the last hour; open in each of the two hours before; the log-odds of the share |
| reach | the share of the area's senders reported there in the last 60 minutes, in the last 15, and two days before | the log-odds of those shares; senders in the area; receivers in the far field; the distance |
| DXCC | heard in the last hour; heard at the same hour two days before; the share of earlier days it was heard | stations heard and receivers in the last hour; heard in each of the two hours before; the log-odds of the share; in how many of the last 24 hours the entity was heard anywhere on the band |

The plainer one is fitted on the days before those it is judged on. The stronger one is fitted on every
other judged day, later ones included, which favours it. Brackets are 95% intervals. For the stronger one
they redraw whole days (bands, DXCC) or stations (reach), on a sample: a third of the bands rows, a fifth
of the DXCC rows, and a third of the reach stations on 12 to 14 December only. The plainer one's use every
row, redrawing blocks of 3 hours and paths, stations or areas.
