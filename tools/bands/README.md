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
quarters; on the real capture from 2026-12-06T16:30Z, 10 runs pass under 48 MB.
