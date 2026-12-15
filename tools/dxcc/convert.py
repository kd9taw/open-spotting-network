# convert.py: check.py's LightGBM model.txt -> the server's model (src/dxcc.ts DxModel) and a
# golden fixture of rows whose chance the server's code must reproduce.
#   python convert.py <cache> <cut ISO> <model json out> <golden out>
# The model's fields are the busiest fields check.py judged, or null (every field) when the
# other fields passed the same bars.
import json, sys, numpy as np, lightgbm as lgb
C, CUT, OUT, GOLD = sys.argv[1:5]
names = json.load(open(f'{C}/names.json'))
verdict = json.load(open(f'{C}/verdict.json'))
assert verdict['pass'], 'check.py did not pass: nothing is converted'
b = lgb.Booster(model_file=f'{C}/model.txt')
d = b.dump_model()
assert d['feature_names'] == [f'Column_{i}' for i in range(len(names))] or d['feature_names'] == names, d['feature_names'][:3]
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
        assert node['missing_type'] in ('None', 'NaN', 'Zero'), node['missing_type']   # no NaN in the rows
        assert not node.get('default_left') or node['missing_type'] != 'Zero', 'zero as missing'
        i = node['split_index']; f[i] = node['split_feature']; th[i] = node['threshold']
        l[i] = ref(node['left_child']); r[i] = ref(node['right_child'])
        walk(node['left_child']); walk(node['right_child'])
    if 'leaf_index' in s and n == 1: trees.append({'f': [], 't': [], 'l': [], 'r': [], 'v': [s['leaf_value']]}); continue
    walk(s); trees.append({'f': f, 't': th, 'l': l, 'r': r, 'v': v})
model = {'features': names, 'cut': CUT, 'modes': ['FT8', 'FT4'], 'fields': None if verdict['rest'] else json.load(open(f'{C}/top.json')),
         'baseline': json.load(open(f'{C}/baseline.json')), 'trees': trees}
json.dump(model, open(OUT, 'w'), separators=(',', ':'))
# golden: rows of the judged hours, half heard in the last hour, as float64 from the float32 matrix
NF = len(names); X = np.fromfile(f'{C}/X.f32', dtype='f4').reshape(-1, NF); T = np.load(f'{C}/test_idx.npy')
rng = np.random.default_rng(3); heard = T[X[T, names.index('n1')] > 0]
idx = np.sort(np.concatenate([rng.choice(T, 30, replace=False), rng.choice(heard, 30, replace=False)]))
x = X[idx].astype('f8'); p = b.predict(x)
json.dump({'note': 'rows of the held-out check with LightGBM\'s chance for each (tools/dxcc/convert.py)', 'rows': [{'x': [float(a) for a in row], 'p': float(q)} for row, q in zip(x, p)]}, open(GOLD, 'w'), separators=(',', ':'))
print('trees', len(trees), 'fields', 'all' if model['fields'] is None else len(model['fields']))
