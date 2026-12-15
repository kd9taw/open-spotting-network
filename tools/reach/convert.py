# convert.py: check.py's two LightGBM models -> the server's data files (src/reach.ts ReachModel)
# and a golden file of judged rows whose chances the server's code must reproduce to 1e-9.
#   python convert.py <rows dir> <cut ISO> <src dir> <golden out>
import json, sys, numpy as np, lightgbm as lgb
C, CUT, SRC, GOLD = sys.argv[1:5]
names = json.load(open(f'{C}/names.json')); NF = len(names); NFF = NF - 2
assert names[NFF:] == ['off', 'has'], names

def trees_of(b, want):
    d = b.dump_model()
    assert d['feature_names'] == want, 'feature order'
    assert d['objective'].startswith('binary sigmoid:1'), d['objective']
    out = []
    for t in d['tree_info']:
        s = t['tree_structure']; n = t['num_leaves']
        if n == 1:
            out.append({'f': [], 't': [], 'l': [], 'r': [], 'v': [s['leaf_value']]}); continue
        f = [0] * (n - 1); th = [0.0] * (n - 1); l = [0] * (n - 1); r = [0] * (n - 1); v = [0.0] * n
        ref = lambda node: ~node['leaf_index'] if 'leaf_index' in node else node['split_index']
        def walk(node):
            if 'leaf_index' in node:
                v[node['leaf_index']] = node['leaf_value']; return
            assert node['decision_type'] == '<=', node['decision_type']
            assert node['missing_type'] in ('None', 'NaN'), node['missing_type']   # no NaN in the rows
            i = node['split_index']; f[i] = node['split_feature']; th[i] = node['threshold']
            l[i] = ref(node['left_child']); r[i] = ref(node['right_child'])
            walk(node['left_child']); walk(node['right_child'])
        walk(s); out.append({'f': f, 't': th, 'l': l, 'r': r, 'v': v})
    return out

X = np.fromfile(f'{C}/X.f32', dtype='f4').reshape(-1, NF)
J = np.load(f'{C}/judged.npz'); idx = J['idx']
rng = np.random.default_rng(3)
gold = {'note': 'judged rows of the check with LightGBM\'s chance for each (tools/reach/check.py)'}
for name, cols in (('field', NFF), ('offset', NF)):
    b = lgb.Booster(model_file=f'{C}/model-{name}.txt')
    want = names[:cols]
    trees = trees_of(b, want)
    out = f'{SRC}/reach-model.json' if name == 'field' else f'{SRC}/reach-offset-model.json'
    json.dump({'features': want, 'cut': CUT, 'trees': trees}, open(out, 'w'), separators=(',', ':'))
    if name == 'field':
        pick = np.sort(rng.choice(idx, 40, replace=False))
    else:
        h = X[idx, NF - 1] == 1
        pick = np.sort(np.concatenate([rng.choice(idx[h], 20, replace=False), rng.choice(idx[~h], 20, replace=False)]))
    x = X[pick][:, :cols].astype('f8'); p = b.predict(x)
    # The judged chances check.py printed for these rows are the same: one model, one prediction.
    jp = J[name][np.searchsorted(idx, pick)]
    assert np.allclose(p, jp, atol=1e-12), 'golden rows disagree with check.py'
    gold[name] = [{'x': [float(a) for a in row], 'p': float(c)} for row, c in zip(x, p)]
    print(name, 'trees', len(trees), 'bytes', len(json.dumps({'trees': trees}, separators=(',', ':'))))
json.dump(gold, open(GOLD, 'w'), separators=(',', ':'))
