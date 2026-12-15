# check.py: the held-out check of the DXCC next-hour forecast. Rows from features.mjs (the
# server's own tally and inputs). Fits before the cut on the busiest fields, as the study did,
# and judges the hours after it against the best of the study's four simple forecasts (heard
# last hour; heard this hour yesterday; the share of days heard; a logistic of the three).
# PASS needs, on the busiest fields: at least 48 measured hours and 3 M cell-hours judged; an
# edge of at least 8.0%; one-sided 5% bootstrap bounds of at least 7.5% over entities and over
# areas; said against happened within 0.04 in each tenth (deciles of the chance said, as the
# study). The other fields are judged apart: they get a chance only if they pass the same bars
# with at least 100,000 cell-hours. Area-rare rows are printed; a negative edge there is a FAIL.
#   python check.py <cache> <cut ISO> <fields>
import json, sys, datetime as dt, numpy as np, pandas as pd, lightgbm as lgb
from sklearn.linear_model import LogisticRegression
C, CUT_ISO, NFIELDS = sys.argv[1], sys.argv[2], int(sys.argv[3])
CUT_H = int(dt.datetime.fromisoformat(CUT_ISO.replace('Z', '+00:00')).timestamp()) // 3600
names = json.load(open(f'{C}/names.json')); NF = len(names); col = {n: i for i, n in enumerate(names)}
X = np.fromfile(f'{C}/X.f32', dtype='f4').reshape(-1, NF)
M = np.fromfile(f'{C}/meta.i32', dtype='i4').reshape(-1, 4)
E, key, y, rare = M[:, 0], M[:, 1], M[:, 2].astype('f4'), M[:, 3].astype(bool)
field = key // 16384; ent = key % 1024
fields = json.load(open(f'{C}/fields.json')); top = [f for f, _ in fields[:NFIELDS]]
fidx = lambda c: (ord(c[0]) - 65) * 18 + ord(c[1]) - 65
inTop = np.isin(field, [fidx(f) for f in top])
print('rows', len(y), 'hours', len(np.unique(E)), 'top fields', NFIELDS, 'their share of receiver-band-hours before the cut',
      round(sum(v for _, v in fields[:NFIELDS]) / sum(v for _, v in fields), 3))
tr = inTop & (E + 1 <= CUT_H); te = E >= CUT_H
rng = np.random.default_rng(7)
idx = np.where(tr)[0]; idx = np.sort(rng.choice(idx, 4_000_000, replace=False)) if len(idx) > 4_000_000 else idx
print('fit rows', tr.sum(), '(sampled', len(idx), ') hours', len(np.unique(E[tr])), '| judged rows', te.sum(), 'hours', len(np.unique(E[te])))
m = lgb.LGBMClassifier(n_estimators=400, num_leaves=63, learning_rate=0.05, subsample=0.7, subsample_freq=1, colsample_bytree=0.8,
                       min_child_samples=100, verbose=-1, n_jobs=8, random_state=7).fit(X[idx], y[idx])
m.booster_.save_model(f'{C}/model.txt')
B3 = lambda Z: np.column_stack([Z[:, col['n1']] > 0, Z[:, col['yd']] > 0, Z[:, col['share']]]).astype(float)
lr = LogisticRegression(max_iter=300).fit(B3(X[idx]), y[idx])
json.dump({'coef': [float(c) for c in lr.coef_[0]], 'intercept': float(lr.intercept_[0])}, open(f'{C}/baseline.json', 'w'))
json.dump(top, open(f'{C}/top.json', 'w'))
p = m.predict_proba(X[te])[:, 1]; T = te.nonzero()[0]
np.save(f'{C}/test_idx.npy', T); np.save(f'{C}/test_p.npy', p)
base = {'last hour': (X[T, col['n1']] > 0).astype(float), 'yesterday': (X[T, col['yd']] > 0).astype(float),
        'days share': X[T, col['share']].astype(float), 'logistic of 3': lr.predict_proba(B3(X[T]))[:, 1]}
def boot(a, b, g, n=300, seed=1):
    u, inv = np.unique(g, return_inverse=True); sa = np.bincount(inv, a); sb = np.bincount(inv, b); r = np.random.default_rng(seed); o = []
    for _ in range(n):
        w = np.bincount(r.integers(0, len(u), len(u)), minlength=len(u)); o.append(1 - (w @ sb) / (w @ sa))
    return float(np.quantile(o, 0.05)), len(u)
def judge(s, label, bars):
    yy = y[T][s]; pp = p[s]; hours = len(np.unique(E[T][s]))
    bb = {k: (v[s] - yy) ** 2 for k, v in base.items()}; best = min(bb, key=lambda k: bb[k].mean())
    bm = (pp - yy) ** 2; e = 1 - bm.mean() / bb[best].mean()
    le, ne = boot(bb[best], bm, ent[T][s]); la, na = boot(bb[best], bm, field[T][s])
    q = pd.qcut(pp, 10, duplicates='drop'); cal = pd.DataFrame({'said': pp, 'happened': yy}).groupby(q, observed=True).mean()
    worst = float((cal.said - cal.happened).abs().max())
    print(f'\n{label}: cell-hours {s.sum()}, hours {hours}, heard {yy.mean():.4f}, entities {ne}, areas {na}')
    print('  Brier: ' + ', '.join(f'{k} {v.mean():.5f}' for k, v in bb.items()) + f'; best {best}; model {bm.mean():.5f}')
    print(f'  edge {e*100:.2f}%, one-sided 5% bound over entities {le*100:.2f}%, over areas {la*100:.2f}%; worst said-happened by tenth {worst:.3f}')
    print('  calibration (said -> happened): ' + str([(round(a, 3), round(b, 3)) for a, b in zip(cal.said, cal.happened)]))
    if bars is None: return e
    minRows, = bars
    ok = hours >= 48 and s.sum() >= minRows and e >= 0.08 and le >= 0.075 and la >= 0.075 and worst <= 0.04
    print('  ->', 'PASS' if ok else 'FAIL')
    return ok
ok = judge(inTop[T], f'THE {NFIELDS} BUSIEST FIELDS', (3_000_000,))
rest = judge(~inTop[T], 'THE OTHER FIELDS', (100_000,))
er = judge(inTop[T] & rare[T], 'AREA-RARE ROWS (busiest fields; heard from the field in under 24 of the last 168 hours)', None)
if er < 0: ok = False; print('  -> FAIL: negative edge on area-rare rows')
json.dump({'pass': bool(ok), 'rest': bool(rest)}, open(f'{C}/verdict.json', 'w'))
print('\nCHECK', 'PASS' if ok else 'FAIL', '| other fields', 'PASS' if rest else 'FAIL (next stays null there)')
