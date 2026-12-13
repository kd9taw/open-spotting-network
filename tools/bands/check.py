# check.py: the held-out check of tasks/spot-window-design.md section 4, at every quarter end.
# Rows from features.mjs (the server's own code). Fit on decisions whose target window ends
# at or before the cut; judge on decisions at or after it, separately at each quarter phase
# (decision at :00, :15, :30, :45). Baselines as in the study (t1_openings.py).
# Pass: model 10% or better than the best baseline at each phase, field-pair bootstrap 2.5%
# bound above zero, said-against-happened within 3 points in every tenth with n >= 1000.
import json, sys, numpy as np, pandas as pd, lightgbm as lgb
from sklearn.linear_model import LogisticRegression
C = sys.argv[1]; CUT_Q = int(sys.argv[2])   # cut as a quarter index since T0
rng = np.random.default_rng(11)
names = json.load(open(f'{C}/names.json')); NF = len(names)
X = np.fromfile(f'{C}/X.f32', dtype='f4').reshape(-1, NF)
M = np.fromfile(f'{C}/meta.i32', dtype='i4').reshape(-1, 3)
q, cell, y = M[:, 0], M[:, 1], M[:, 2].astype('f4')
print('rows', len(y), 'decisions', len(np.unique(q)), 'features', NF)
tr = (q + 4) <= CUT_Q; te = q >= CUT_Q
print('train rows', tr.sum(), 'test rows', te.sum(), 'open rate train', y[tr].mean().round(4), 'test', y[te].mean().round(4))
col = {n: i for i, n in enumerate(names)}
F = lambda n, m: X[m, col[n]]
# model: fit on the first 80% of training decisions, early stop on the last 20%
tq = np.unique(q[tr]); hc = np.quantile(tq, 0.8); a = tr & (q <= hc); v = tr & (q > hc)
params = dict(objective='binary', learning_rate=0.05, num_leaves=127, min_data_in_leaf=200, feature_fraction=0.8,
              bagging_fraction=0.8, bagging_freq=1, verbose=-1, num_threads=8, seed=7)
m = lgb.train(params, lgb.Dataset(X[a], y[a], feature_name=names), 2000, valid_sets=[lgb.Dataset(X[v], y[v], feature_name=names)],
              callbacks=[lgb.early_stopping(50, verbose=False)])
print('trees', m.best_iteration)
m.save_model(f'{C}/model.txt', num_iteration=m.best_iteration)
bl = ['o0', 'o_y', 'clim']
lr = LogisticRegression(max_iter=1000).fit(np.column_stack([F(n, tr) for n in bl]), y[tr])
T = pd.DataFrame({'q': q[te], 'cell': cell[te], 'y': y[te]})
T['m'] = m.predict(X[te], num_iteration=m.best_iteration)
T['b_rate'] = y[tr].mean(); T['b_last'] = F('o0', te); T['b_yest'] = F('o_y', te); T['b_clim'] = F('clim', te)
T['b_lr'] = lr.predict_proba(np.column_stack([F(n, te) for n in bl]))[:, 1]
T['phase'] = (T.q % 4) * 15
sf = (T.cell // 324) % 324; rf = T.cell % 324
T['pair'] = np.minimum(sf, rf) * 324 + np.maximum(sf, rf); T['band'] = T.cell // (324 * 324); T['sfrf'] = sf * 324 + rf
T['s0'] = F('s0', te); T['o0'] = F('o0', te)
T.to_parquet(f'{C}/test.parquet')
BASE = ['b_rate', 'b_last', 'b_yest', 'b_clim', 'b_lr']
brier = lambda d, c: float(((d[c] - d.y) ** 2).mean())
ok = True
def judge(d, label):
    global ok
    b = {c: brier(d, c) for c in BASE + ['m']}
    best = min(BASE, key=lambda c: b[c])
    edge = 1 - b['m'] / b[best]
    g = d.assign(em=(d.m - d.y) ** 2, eb=(d[best] - d.y) ** 2).groupby('pair')[['em', 'eb']].sum().values
    bs = [1 - s[0] / s[1] for s in (g[rng.integers(0, len(g), len(g))].sum(0) for _ in range(500))]
    lo = float(np.quantile(bs, 0.025))
    d = d.assign(bin=np.minimum(9, (d.m * 10).astype(int)))
    cal = d.groupby('bin').agg(n=('y', 'size'), said=('m', 'mean'), happened=('y', 'mean'))
    worst = float((cal[cal.n >= 1000].said - cal[cal.n >= 1000].happened).abs().max())
    passed = edge >= 0.10 and lo > 0 and worst <= 0.03
    print(f'\n{label}: n={len(d)} open {d.y.mean():.4f} decisions {d.q.nunique()} | ' + ' '.join(f'{c} {b[c]:.5f}' for c in BASE + ['m']))
    print(f'  best baseline {best}; model edge {edge:.3f}, field-pair bootstrap 2.5% {lo:.3f}; worst said-happened gap {worst:.3f} -> {"PASS" if passed else "FAIL"}')
    print('  ' + cal.round(3).to_string().replace('\n', '\n  '))
    return passed
judge(T, 'ALL test')
for ph in (0, 15, 30, 45): ok &= judge(T[T.phase == ph], f'PHASE :{ph:02d}')
for day in sorted((T.q // 96).unique()): judge(T[T.q // 96 == day], f'test day index {day} (informative)')
# best band: per ordered field pair and decision with some band open in the target window
res = {'last': [0, 0], 'model': [0, 0]}; n = 0
for (k, qq), g in T.groupby(['sfrf', 'q']):
    if g.y.sum() == 0: continue
    n += 1
    mp = g.loc[g.m.idxmax()]; res['model'][0] += mp.y
    if g.o0.sum() > 0:
        lp = g.loc[g.s0.where(g.o0 == 1, -1).idxmax()]; res['last'][0] += lp.y
print(f'\nBEST BAND: {n} field-pair decisions with some band open next; pick open next: model {res["model"][0]/n:.3f}, last-hour busiest open band {res["last"][0]/n:.3f}')
print('\nCHECK', 'PASS' if ok else 'FAIL')
