# Makes test/score-form-golden.json: a made-up fit of score version 1's form (FORM 1, 14 inputs),
# by the frozen test's own preparation and model, and made-up graded rows with the p that model
# gives. Every number is invented (seeded); no record or spot is read.
#
#   python3 -I test/score-form-golden.py > test/score-form-golden.json
#
# with scikit-learn 1.10.0, numpy 2.5.5, pandas 3.1.2, scipy 1.18.1 (the test's software).
#
# The rows are written as a kept copy holds them (h, basis, the request's dB and the ten kept
# values of src/score-inputs.ts keepInputs), so the test works them through inputsOf as the
# server does. Each row carries:
#   inputs   inputs 1 to 14 as the frozen test's pandas works them out (null where missing);
#   p        the form's p with the sum taken input by input, in the listed order, then rounded to
#            the form's `digits` decimal places (the server's rule);
#   pModel   scikit-learn's own predict_proba, clipped, rounded the same way.
# Unrounded, the two differ in the last bit or two: scikit-learn leaves the order of its sum to
# the BLAS library, and numpy's log and exp are not JavaScript's. Rounded, they are the same.
import json, math, sys, warnings
import numpy as np, pandas as pd
from sklearn.linear_model import LogisticRegression
from scipy.special import expit
warnings.filterwarnings("ignore")

rng = np.random.default_rng(20261219)
N_FIT, N_GRADED = 1500, 600

def made_up(n, wild=False):
    """Rows as a kept copy holds them: h, basis, the request's dB and the ten kept values."""
    rows = []
    for i in range(n):
        h = float(rng.choice([0.0, 1.0, 1e-9, 0.999999999])) if rng.random() < 0.03 else float(rng.beta(1.2, 2.0))
        basis = "area" if rng.random() < 0.3 else "own"
        snr = None if rng.random() < 0.3 else int(rng.integers(-24, 21))
        off_band = rng.random() < 0.02         # a band outside the study's list: every spot input missing
        placed = rng.random() < 0.9            # the dx's place is known
        def maybe(p, v): return None if rng.random() < p else v
        ops_med = maybe(0.4, float(rng.integers(-24, 15)) + (0.5 if rng.random() < 0.3 else 0.0))
        near_snr = maybe(0.5, float(rng.integers(-24, 15))) if placed else None
        near_n = int(rng.poisson(4)) if placed else None
        heard = int(rng.random() < 0.25)
        heard_snr = float(rng.integers(-24, 10)) if heard else None
        dx_med = maybe(0.2, float(rng.integers(-24, 15)))
        dx_n = int(rng.poisson(30))
        n = int(rng.poisson(6)); ok = int(rng.binomial(n, 0.5)) if n else 0; n10 = int(rng.binomial(n, 0.2)) if n else 0
        if wild and rng.random() < 0.1:        # far outside the fit's spread: clipped at 5 sd
            dx_n, ops_med, n10 = int(rng.integers(5000, 90000)), 120.0, int(rng.integers(200, 400)); n = max(n, n10)
        spot = [ops_med, near_snr, near_n, heard, heard_snr, dx_med, dx_n]
        if off_band: spot = [None] * 7
        rows.append(dict(op=int(rng.integers(0, 40)), h=h, basis=basis, snr=snr, of=spot + [n, ok, n10]))
    return rows

def frame(rows):
    """The frozen test's columns, as forms.py names and works them out (its evalib and add_context lines)."""
    D = pd.DataFrame([dict(op=r["op"], h=r["h"], basis=r["basis"], csnr=(np.nan if r["snr"] is None else r["snr"]),
        ops_snr_med=r["of"][0], ops_near1500_snr=r["of"][1], ops_near1500_n=r["of"][2], dx_heard_me30=r["of"][3],
        dx_heard_me_snr=r["of"][4], dxs_snr_med=r["of"][5], dxs_n30=r["of"][6], dx_prev_n=r["of"][7], dx_prev_ok=r["of"][8],
        dx_calls_10m=r["of"][9]) for r in rows]).astype({c: float for c in ["csnr", "ops_snr_med", "ops_near1500_snr", "ops_near1500_n", "dx_heard_me30", "dx_heard_me_snr", "dxs_snr_med", "dxs_n30"]})
    # ---- evalib.logit and load's columns (verbatim) ----
    def logit(h):
        h = np.clip(h, 1e-6, 1 - 1e-6); return np.log(h / (1 - h))
    D["x"] = logit(D["h"].astype(float)); D["area"] = (D["basis"] == "area").astype(float)
    D["db"] = D["csnr"].astype(float) / 10
    # ---- models.add_context: the lines the form uses (verbatim) ----
    D["dx_rate"] = (D["dx_prev_ok"] + 5 * 0.5) / (D["dx_prev_n"] + 5)
    D["x_db"] = D["x"] * D["db"]
    for c in D.columns:
        if c.endswith(("_n5", "_n15", "_n30", "_n")) and not c.startswith(("path", "into", "from", "band", "op_", "dx_prev", "retry")): D[c] = np.log1p(D[c])
    for c in ("dx_prev_n",): D[c + "_l"] = np.log1p(D[c])
    return D

# ---- models.design and opw (verbatim) ----
def design(tr, te, cols):
    """Median-impute from the training rows, add was-missing flags, standardise; band as one-hot."""
    Xa, Xb = [], []
    for c in cols:
        if c == "band_ix":
            for b in range(12): Xa.append((tr[c] == b).values.astype(float)); Xb.append((te[c] == b).values.astype(float))
            continue
        a, b = tr[c].astype(float).values, te[c].astype(float).values
        med = np.nanmedian(a) if np.isfinite(a).any() else 0.0
        if np.isnan(a).mean() > 0.02: Xa.append(np.isnan(a).astype(float)); Xb.append(np.isnan(b).astype(float))
        a = np.where(np.isnan(a), med, a); b = np.where(np.isnan(b), med, b)
        sd = a.std() or 1.0; Xa.append((a - a.mean()) / sd); Xb.append(np.clip((b - a.mean()) / sd, -5, 5))
    return np.column_stack(Xa), np.column_stack(Xb)
def opw(tr):
    """Training weights: each operator's calls weigh 1/sqrt(n), between pooled and the gate's equal weighting."""
    n = tr.groupby("op")["op"].transform("size").values.astype(float); w = 1 / np.sqrt(n); return w / w.mean()

FORM1 = ["x", "area", "db", "x_db", "ops_snr_med", "ops_near1500_snr", "ops_near1500_n", "dx_heard_me30", "dx_heard_me_snr", "dxs_snr_med", "dxs_n30", "dx_rate", "dx_prev_n_l", "dx_calls_10m"]

fit_rows, graded_rows = made_up(N_FIT), made_up(N_GRADED, wild=True)
tr, te = frame(fit_rows), frame(graded_rows)
# A made-up truth, so the fit has something to find.
z = 0.9 * tr["x"].values - 0.3 * tr["area"].values + 0.4 * np.nan_to_num(tr["db"].values) + 0.8 * tr["dx_heard_me30"].fillna(0).values + 2 * (tr["dx_rate"].values - 0.5)
tr["ok"] = (rng.random(len(tr)) < expit(z)).astype(int)

Xa, Xb = design(tr, te, FORM1)
m = LogisticRegression(C=1.0, max_iter=5000)
m.fit(Xa, tr["ok"].values, sample_weight=opw(tr))
p_model = np.clip(m.predict_proba(Xb)[:, 1], 0.01, 0.99)

# The version's numbers, read off the same steps design() takes, column by column.
coef, k = m.coef_[0], 0
inputs = []
for c in FORM1:
    a = tr[c].astype(float).values
    med = np.nanmedian(a) if np.isfinite(a).any() else 0.0
    one = {"name": c, "median": float(med)}
    if np.isnan(a).mean() > 0.02: one["missing"] = float(coef[k]); k += 1
    a = np.where(np.isnan(a), med, a)
    sd = a.std() or 1.0
    one.update(mean=float(a.mean()), sd=float(sd), weight=float(coef[k])); k += 1
    inputs.append(one)
assert k == len(coef) == Xb.shape[1]
DIGITS = 6
form = {"inputs": inputs, "intercept": float(m.intercept_[0]), "clip": 5, "p": [0.01, 0.99], "digits": DIGITS}
def rounded(p):
    """To DIGITS decimal places, halves up, as JavaScript's Math.round(p * 10 ** DIGITS) / 10 ** DIGITS."""
    x = p * 10.0 ** DIGITS; r = math.floor(x)
    return (r + 1 if x - r >= 0.5 else r) / 10.0 ** DIGITS

# The server's rule: the sum input by input in the listed order (a missing input's flag, then the
# input), then the intercept; the same matrix Xb, so only the order of the sum differs from the model's.
def ordered(row):
    s = 0.0
    for j in range(len(row)): s += row[j] * coef[j]
    return s + m.intercept_[0]
raw = np.clip(expit(np.array([ordered(r) for r in Xb])), 0.01, 0.99)
p, p_rounded_model = [rounded(float(v)) for v in raw], [rounded(float(v)) for v in p_model]

nul = lambda v: None if (v is None or (isinstance(v, float) and math.isnan(v))) else float(v)
out = {
    "about": "Made-up numbers only. Written by test/score-form-golden.py; do not edit.",
    "form": form,
    "rows": [dict(h=r["h"], basis=r["basis"], snr=r["snr"], of=r["of"], inputs=[nul(te[c].iloc[i]) for c in FORM1], p=p[i], pModel=p_rounded_model[i])
             for i, r in enumerate(graded_rows)],
}
diff = np.abs(raw - p_model)
print(f"rows {len(p)}; unrounded, the ordered sum and the model differ on {int((diff > 0).sum())}, by at most {diff.max():.3g}; rounded, on {sum(a != b for a, b in zip(p, p_rounded_model))}; "
      f"clipped at 5 sd: {int((np.abs(Xb) >= 5).any(axis=1).sum())} rows; at the p clip: {int(((raw == 0.01) | (raw == 0.99)).sum())}", file=sys.stderr)
json.dump(out, sys.stdout, indent=None, separators=(",", ":"))
print()
