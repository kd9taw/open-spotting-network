# check.py: the held-out check of GET /v0/reach. Rows from rows.mjs (the server's own inputs).
# Fits each model once for every sender (the server cannot tell who is on air): LightGBM, early
# stop on the last 20% of the fit's issue times. Judges after the cut, per situation, against
# the logistic of the area rates (the sender left out) fitted per situation; senders weigh
# equally; the lower bound is the lower of the sender and receiving-field bootstrap 2.5% bounds.
#   python check.py <rows dir> <cut ISO> [most trees, default 2000]
# Prints PASS or FAIL; writes model-field.txt, model-offset.txt and judged.npz (test rows' chances).
import json, sys, numpy as np, pandas as pd, lightgbm as lgb
from datetime import datetime, timezone
from sklearn.linear_model import LogisticRegression
C, CUT = sys.argv[1], sys.argv[2]
MOST = int(sys.argv[3]) if len(sys.argv) > 3 else 2000
Q = 900
cut_q = int(datetime.fromisoformat(CUT.replace('Z', '+00:00')).timestamp()) // Q
names = json.load(open(f'{C}/names.json')); NF = len(names); NFF = NF - 2
X = np.fromfile(f'{C}/X.f32', dtype='f4').reshape(-1, NF)
Bs = np.fromfile(f'{C}/base.f32', dtype='f4').reshape(-1, 3)
M = np.fromfile(f'{C}/meta.i32', dtype='i4').reshape(-1, 8)
q, band, pop, sid, rf, y, has = (M[:, i] for i in range(7))
y = y.astype('f8')
SIT = ['on air', 'start', 'pre', 'cold']
tr = q < cut_q; te = ~tr
# The last training hour's targets end at the cut.
assert (q[tr] + 4 <= cut_q).all(), 'a training target reaches past the cut'
print('rows', len(y), 'train', int(tr.sum()), 'judged', int(te.sum()), 'issue times', len(np.unique(q[tr])), '+', len(np.unique(q[te])))
for k, s in enumerate(SIT):
    m = te & (pop == k)
    print(f'  judged {s}: rows {m.sum()}, senders {len(np.unique(sid[m]))}, heard {y[m].mean():.3f}, with a card figure (senders) {pd.Series(has[m]).groupby(sid[m]).first().mean():.3f}')
P = dict(objective='binary', learning_rate=0.05, num_leaves=63, min_data_in_leaf=200, feature_fraction=0.8, verbose=-1, num_threads=16, seed=1)
tq = np.unique(q[tr]); hc = tq[int(0.8 * len(tq))]; a = tr & (q < hc); v = tr & (q >= hc)
rng = np.random.default_rng(5)

def fit(cols, name):
    m = lgb.train(P, lgb.Dataset(X[a][:, cols], y[a], feature_name=[names[c] for c in cols]), MOST,
                  valid_sets=[lgb.Dataset(X[v][:, cols], y[v])], callbacks=[lgb.early_stopping(50, verbose=False)])
    m.save_model(f'{C}/model-{name}.txt', num_iteration=m.best_iteration)
    print(f'{name} model: trees {m.best_iteration}')
    return m.predict(X[te][:, cols].astype('f8'), num_iteration=m.best_iteration)

def boot(A, Bb, cl, n=500):
    u, inv = np.unique(cl, return_inverse=True); sa = np.bincount(inv, A); sb = np.bincount(inv, Bb); k = len(u)
    return float(np.quantile([1 - sa[i].sum() / sb[i].sum() for i in (rng.integers(0, k, k) for _ in range(n))], 0.025))

base = np.zeros(int(te.sum()))
T = pd.DataFrame({'q': q[te], 'band': band[te], 'pop': pop[te], 'sid': sid[te], 'rf': rf[te], 'y': y[te], 'has': has[te]})
for k in range(4):
    f = tr & (pop == k); j = (T['pop'] == k).values
    base[j] = LogisticRegression(max_iter=2000).fit(np.clip(Bs[f], 0, 1), y[f]).predict_proba(np.clip(Bs[te][j], 0, 1))[:, 1]
T['b'] = base
T['field'] = fit(list(range(NFF)), 'field')
T['offset'] = fit(list(range(NF)), 'offset')
T['day'] = T.q * Q // 86400
np.savez(f'{C}/judged.npz', idx=np.flatnonzero(te), field=T.field.values, offset=T.offset.values)
# The same for request-check.mjs: row index, then the two chances, as float64.
np.column_stack([np.flatnonzero(te), T.field.values, T.offset.values]).astype('f8').tofile(f'{C}/judged.f64')

BARS = {'field': {0: 0.07, 1: 0.05, 2: 0.03, 3: None}, 'offset': {0: 0.08, 1: 0.06, 2: 0.07, 3: 0.07}}
ok = True
def judge(d, col):
    w = 1 / d.groupby('sid').y.transform('size').values
    em = w * (d[col] - d.y) ** 2; eb = w * (d.b - d.y) ** 2
    edge = 1 - em.sum() / eb.sum()
    lo = min(boot(em.values, eb.values, d.sid.values), boot(em.values, eb.values, d.rf.values))
    said = float(np.sum(w * d[col]) / w.sum()); happened = float(np.sum(w * d.y) / w.sum())
    days = [1 - em[d.day == x].sum() / eb[d.day == x].sum() for x in sorted(d.day.unique())]
    return edge, lo, said, happened, days
for col in ('field', 'offset'):
    print(f'\n== {col} model')
    for k, s in enumerate(SIT):
        d = T[T['pop'] == k]
        edge, lo, said, happened, days = judge(d, col)
        bar = BARS[col][k]
        passed = True if bar is None else (edge >= bar and lo > 0 and all(x > 0 for x in days))
        cal = ''
        if col == 'offset':
            passed &= abs(said - happened) <= 0.02; cal = ' (within 2 points: ' + ('yes' if abs(said - happened) <= 0.02 else 'NO') + ')'
        line = f'  {s:6s} edge {edge:+.4f} lower bound {lo:+.4f} said {said:.3f} happened {happened:.3f}{cal} days ' + ' '.join(f'{x:+.3f}' for x in days)
        print(line + ('  bar: none, reported' if bar is None else f'  bar {bar:.0%} -> {"PASS" if passed else "FAIL"}'))
        ok &= passed
        if col == 'offset':
            for h, label in ((1, 'with a figure'), (0, 'no figure')):
                dd = d[d.has == h]
                if dd.sid.nunique() < 2:
                    print(f'      {label:13s} too few senders to judge' + ('  bar 8% -> FAIL' if h == 1 else ''))
                    ok &= h == 0
                    continue
                e2, l2, s2, h2, dy2 = judge(dd, col)
                p2 = h == 0 or (e2 >= 0.08 and l2 > 0)
                print(f'      {label:13s} senders {dd.sid.nunique():5d} edge {e2:+.4f} lower bound {l2:+.4f} said {s2:.3f} happened {h2:.3f}' + (f'  bar 8% -> {"PASS" if p2 else "FAIL"}' if h == 1 else ''))
                ok &= p2
    bi = np.minimum(9, (T[col] * 10).astype(int))
    cal = T.assign(bin=bi).groupby('bin').agg(n=('y', 'size'), said=(col, 'mean'), happened=('y', 'mean'))
    big = cal[cal.n >= 1000]; worst = float((big.said - big.happened).abs().max())
    print(f'  all situations, every tenth with 1,000 rows or more: worst said-happened gap {worst:.3f} -> {"PASS" if worst <= 0.03 else "FAIL"}')
    print('  ' + cal.round(3).to_string().replace('\n', '\n  '))
    ok &= worst <= 0.03
print('\nCHECK', 'PASS' if ok else 'FAIL')
