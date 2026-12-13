# convert.py: LightGBM model.txt -> the server's data file (src/bands.ts Model) and a golden
# fixture of rows whose chance the server's code must reproduce.
#   python convert.py <cache> <cut ISO> <model json out> <golden out>
import json, sys, numpy as np, lightgbm as lgb
C, CUT, OUT, GOLD = sys.argv[1:5]
names = json.load(open(f'{C}/names.json'))
b = lgb.Booster(model_file=f'{C}/model.txt')
d = b.dump_model()
assert d['feature_names'] == names, 'feature order'
assert d['objective'].startswith('binary sigmoid:1'), d['objective']
trees = []
for t in d['tree_info']:
    s = t['tree_structure']; n = t['num_leaves']
    f = [0] * (n - 1); th = [0.0] * (n - 1); l = [0] * (n - 1); r = [0] * (n - 1); v = [0.0] * n
    def ref(node):
        return ~node['leaf_index'] if 'leaf_index' in node else node['split_index']
    def walk(node):
        if 'leaf_index' in node:
            v[node['leaf_index']] = node['leaf_value']; return
        assert node['decision_type'] == '<=', node['decision_type']
        assert node['missing_type'] in ('None', 'NaN'), node['missing_type']   # no NaN in the rows
        i = node['split_index']; f[i] = node['split_feature']; th[i] = node['threshold']
        l[i] = ref(node['left_child']); r[i] = ref(node['right_child'])
        walk(node['left_child']); walk(node['right_child'])
    if 'leaf_index' in s and n == 1: trees.append({'f': [], 't': [], 'l': [], 'r': [], 'v': [s['leaf_value']]}); continue
    walk(s); trees.append({'f': f, 't': th, 'l': l, 'r': r, 'v': v})
cells = json.load(open(f'{C}/universe.json'))
json.dump({'features': names, 'cut': CUT, 'cells': cells, 'trees': trees}, open(OUT, 'w'), separators=(',', ':'))
# golden: rows from the test set, as float64 from the float32 matrix
NF = len(names); X = np.fromfile(f'{C}/X.f32', dtype='f4').reshape(-1, NF)
rng = np.random.default_rng(3); o0 = np.where(X[:, names.index('o0')] == 1)[0]
idx = np.sort(np.concatenate([rng.choice(len(X), 30, replace=False), rng.choice(o0, 30, replace=False)]))   # half of them open now
x = X[idx].astype('f8'); p = b.predict(x)
json.dump({'note': 'rows of the check's data with LightGBM\'s chance for each (tasks: bands-now check)', 'rows': [{'x': [float(a) for a in row], 'p': float(q)} for row, q in zip(x, p)]}, open(GOLD, 'w'), separators=(',', ':'))
print('trees', len(trees), 'cells', len(cells))
