# The reach models

How `src/reach-model.json`, `src/reach-offset-model.json` and `test/reach-golden.json` were
made, with the server's own inputs code (`src/reach.ts`, on `src/bands.ts`'s quarters). Paths
are arguments; nothing here reaches a server. The `.mjs` tools load the server's TypeScript,
so they run under `node --experimental-transform-types`.

1. `node replay.mjs <repo> <capture dir> <out> <fromMs> <toMs>`: for each quarter end, the
   hour window, the newest quarter's sides and the counts by field the cron would hold; and
   the counted spots as columns (station hashes, the sender's square, the receiver's field),
   for the targets and situations only. Run several day ranges side by side into one folder.
2. Report cards for the fit and the check: `node tools/build-cards.mjs day <day> <capture>
   <pairs> <bucket>` for each day, in order, into a local bucket folder (never the live one).
3. `node rows.mjs <repo> <replay dir> <cards bucket> <rows out> <fit from> <cut> <judge to>
   <fit T> <judged T>`: at sampled quarter ends, per band, up to 30 senders reported in the
   next hour in each of four situations (on air, start, pre, cold: labels for judging, never
   inputs); one row per receiving field the reply would list, its inputs from `reachDoc` and
   `reachRows`, the target whether a receiver there reports the sender in that hour. The
   offset is the sender's FT8 `sending.db` on the band from the daily run of the day before
   the row's (`cards/v1/<day 00:00Z>/`), rounded to a whole dB as the server rounds it, or
   `none`.
4. `python check.py <rows out> <cut> [most trees]`: fits both models before the cut, judges after
   it, prints PASS or FAIL against the bars below.
5. `python convert.py <rows out> <cut> src test/reach-golden.json`.
6. `node request-check.mjs <repo> <replay dir> <rows out> <judged day>`: the Worker's own
   `reachReply` with the shipped files over one judged day against check.py's chances.

Bars (each situation, senders weighing equally, against the logistic of the area rates with
the sender left out, fitted per situation; lower bound the lower of the sender and
receiving-field bootstrap 2.5% bounds, above zero; each judged day the same sign): field model
7% on air, 5% start, 3% pre, cold reported; offset model 8%, 6%, 7%, 7%, and 8% for the senders
with a card figure in each situation, mean said within 2 points of mean happened; both models,
all situations, said against happened within 3 points in every tenth with 1,000 rows or more.

The models of 2026-12-15: capture of 4 Dec 07:45Z to 14 Dec 22:30Z; fitted on 150 quarter
ends from 9 Dec 00Z to 11 Dec 23Z, judged on 120 from 12 Dec 00Z to 14 Dec 21:15Z (9.5 and 7.6
million rows); 500 trees each (`check.py ... 500`). Left to stop early they took 1,038 and 858
trees for the same edges and twice the memory (14 MB of heap once loaded, against 7.5 MB; the
Worker loads them on the first reach request, never at load). Cards: rows on 9 Dec read the run of 8 Dec (capture from 4 Dec 07:45Z, so under its
168 hours), rows on 10 to 14 Dec the runs of 9 to 13 Dec (the whole 168 hours from the run of 11 Dec on). The
runs of 4 to 7 Dec had no sending figure: their coverage check had too few to judge.

| Situation | Field model | Lower bound | Offset model | Lower bound | With a figure |
|---|---|---|---|---|---|
| on air | +7.7% | 7.2 | +9.7% | 9.0 | +10.2% |
| start | +6.6% | 6.2 | +9.5% | 8.8 | +11.0% |
| pre | +5.6% | 5.2 | +15.0% | 14.1 | +14.5% |
| cold | +1.8% (no bar) | 1.2 | +16.1% | 15.1 | +23.3% |

Said against happened, all situations: within 2.0 points (field) and 1.6 (offset) in every
tenth; the offset model's mean said within 1.6 points of happened in each situation; the field
model says 17.9% for cold senders where 13.8% happened. Every judged day the same sign. The
Worker's own `reachReply` with these files gave check.py's chance for every one of the
4,592,186 chances (both models) of 13 Dec.

Needs Python with numpy, pandas, scikit-learn and lightgbm 4.7.
