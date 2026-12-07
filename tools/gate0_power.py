# Power of Gate 0 as decision 118 runs it (with decision 120's counting): up to three
# attempts, each a version read once at 1,000 counted calls from 25 operators. A simulation
# with stated assumptions, not a measurement. Stdlib only, seeded, so a rerun prints the same.
#
#   python3 tools/gate0_power.py [attempts per edge, default 600] [--spread] [--check]
#
# --spread is the sensitivity run: the spread between operators doubled (USER_SD 0.4 to
# 0.8), at true edges 0%, 4%, 6% and 8% only.
#
# THE PASS MARK, on each attempt, as tools/grade-version.mjs judges it: against each of two
# baselines the score's Brier is better by 6% or more (point estimate, operators weighing the
# same) and the one-sided 95% lower bound of the mean per-operator Brier gain is above zero
# under both bootstraps (operators redrawn; whole UTC days redrawn). Each baseline is
# decision 15's better of two rules (the contact rate; a logistic curve in the record's dB
# over 10, Newton with ridge 1), worked out two ways: today's (each operator's numbers fitted
# on every other operator's graded calls) and from the past only (fitted once on the
# version's fit calls). Printed with and without decision 29, which the real verdict also
# needs: as the owner separated it on 2026-12-07, with any one operator's calls taken out
# both lower bounds stay above zero against each baseline (today's refitted without that
# operator); the 6% bar is judged once, on every operator, and not again.
#
# ASSUMPTIONS (each a choice, not a fact):
# - The truth. A call's log-odds of a logged contact is MU + DB_SLOPE*(dB-DB_MEAN)/10 + r,
#   r = operator + UTC day + call, normal with sds USER_SD, DAY_SD, CALL_SD (sd of the
#   whole about 1.2, rate about 45%, as the old sizing). The operator term is everything
#   that makes one station likelier to get through than another at the same dB: power
#   (operators declare 5 W to 1,000 W), antenna, location. USER_SD 0.4 puts most
#   operators within about 2x of the typical odds; --spread doubles it. dB is a whole number, normal
#   around DB_MEAN with sd DB_SD, clipped to DB_MIN..DB_MAX; every call has one.
# - The score sees the dB exactly and the rest (r) through evidence correlated RHO with it;
#   its step is decision 117's form, logistic(a + b*evidence + c*dB/10), with the numbers
#   it would get from unlimited data (no fitting loss: the edge is the version's own).
# - THE TRUE EDGE is 1 - Brier(score)/Brier(best dB curve) on a large population, calls
#   weighing the same. RHO is set by bisection to hit each edge; RHO = 0 is no edge at all:
#   the score is then the dB curve itself.
# - Counting. 25 operators; each one's share of the 1,000 is lognormal (sd SHARE_SD), at
#   most 100. Each operator calls on its own random set of the DAYS UTC days, about one day
#   per CALLS_PER_DAY of its calls. One operator per address marker, so decision 118's
#   marker cap (100 a marker a day) never binds: every counted call is graded. Every call
#   has a score (coverage 100%). The read is at exactly 1,000 counted calls (the real one
#   is at the next midnight, a day's calls more).
# - The past-only baseline is fitted on FIT_CALLS calls from FIT_USERS other operators,
#   drawn from the same truth (no drift between the fit and the grading).
# - Attempts are independent and every version has the same true edge. Calls during the
#   notice week and between a read and the next start are never graded and are not counted
#   here: "calls" below are graded calls only.
# - RESAMPLES bootstrap draws (the grader uses 2,000); a lower bound is only worked out
#   when the point estimate already clears the bar, since both must hold.
import math, os, random, statistics, sys
from multiprocessing import Pool

BAR = 0.06; USERS = 25; CALLS = 1000; CAP = 100; TRIES = 3; RESAMPLES = 1000
MU = -0.2; DB_MEAN = -10; DB_SD = 7; DB_MIN = -25; DB_MAX = 20; DB_SLOPE = 1.0
USER_SD = 0.4; DAY_SD = 0.3; CALL_SD = 0.84
R_SD = math.sqrt(USER_SD**2 + DAY_SD**2 + CALL_SD**2)
SHARE_SD = 0.8; DAYS = 49; CALLS_PER_DAY = 3
FIT_CALLS = 300; FIT_USERS = 15; FIT_DAYS = 28
POP = 30000; SEED = 20261207
EDGES = (0.0, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.10)

sig = lambda x: 1 / (1 + math.exp(-x))
mean = lambda xs: sum(xs) / len(xs)


def logistic(xs, ys, ridge=0.0, iters=100):
    """Newton's method; xs are rows of inputs (an intercept is added), ys 0/1, ridge as src/gate0.ts."""
    k = len(xs[0]) + 1
    w = [0.0] * k
    for _ in range(iters):
        g = [-ridge * v for v in w]
        h = [[ridge if i == j else 0.0 for j in range(k)] for i in range(k)]
        for x, y in zip(xs, ys):
            v = (1.0,) + tuple(x)
            p = sig(sum(a * b for a, b in zip(w, v)))
            q = p * (1 - p)
            for i in range(k):
                g[i] += (y - p) * v[i]
                for j in range(i + 1):
                    h[i][j] += q * v[i] * v[j]
        for i in range(k):
            for j in range(i):
                h[j][i] = h[i][j]
        d = solve(h, g)
        w = [a + b for a, b in zip(w, d)]
        if sum(abs(v) for v in d) < 1e-10:
            break
    return w


def solve(a, b):
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        piv = max(range(c, n), key=lambda r: abs(m[r][c]))
        m[c], m[piv] = m[piv], m[c]
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                m[r] = [x - f * y for x, y in zip(m[r], m[c])]
    return [m[i][n] / m[i][i] for i in range(n)]


def snr_rule(tally):
    """src/gate0.ts's snrRule on whole-number dB: tally maps dB to [calls, contacts]."""
    a = b = 0.0
    for _ in range(100):
        ga, gb, haa, hab, hbb = -a, -b, 1.0, 0.0, 1.0
        for db, (n, s) in tally.items():
            x = db / 10; p = sig(a + b * x); w = n * p * (1 - p)
            ga += s - n * p; gb += (s - n * p) * x
            haa += w; hab += w * x; hbb += w * x * x
        det = haa * hbb - hab * hab
        da = (hbb * ga - hab * gb) / det; dd = (haa * gb - hab * ga) / det
        a += da; b += dd
        if abs(da) + abs(dd) < 1e-10:
            break
    return {db: sig(a + b * db / 10) for db in range(DB_MIN, DB_MAX + 1)}


def tally_of(rows):
    t = {}
    for r in rows:
        c = t.setdefault(r[2], [0, 0]); c[0] += 1; c[1] += r[3]
    return t


def draw_db(rnd):
    return min(DB_MAX, max(DB_MIN, round(rnd.gauss(DB_MEAN, DB_SD))))


def truth(db, r):
    return MU + DB_SLOPE * (db - DB_MEAN) / 10 + r


# --- the true edge -------------------------------------------------------------------------

def population():
    rnd = random.Random(SEED)
    pop = []
    for _ in range(POP):
        db = draw_db(rnd); r = rnd.gauss(0, R_SD)
        pop.append((db, r / R_SD, rnd.gauss(0, 1), 1 if rnd.random() < sig(truth(db, r)) else 0))
    return pop


def step_for(rho, pop):
    """The score's step for evidence correlation rho, and its true edge on the population."""
    ev = [rho * z + math.sqrt(1 - rho * rho) * e for _, z, e, _ in pop]
    ys = [y for *_, y in pop]
    w = logistic([(v, db / 10) for v, (db, *_) in zip(ev, pop)], ys)
    curve = snr_rule(tally_of([(0, 0, db, y) for db, _, _, y in pop]))
    sb = mean([(sig(w[0] + w[1] * v + w[2] * db / 10) - y) ** 2 for v, (db, *_, y) in zip(ev, pop)])
    bb = mean([(curve[db] - y) ** 2 for db, *_, y in pop])
    return w, 1 - sb / bb


def calibrate(edge, pop):
    if edge == 0:
        return 0.0, step_for(0.0, pop)[0], 0.0
    lo, hi = 0.0, 1.0
    for _ in range(16):
        mid = (lo + hi) / 2
        if step_for(mid, pop)[1] < edge: lo = mid
        else: hi = mid
    rho = (lo + hi) / 2
    w, got = step_for(rho, pop)
    return rho, w, got


# --- one attempt ---------------------------------------------------------------------------

def shares(rnd):
    w = [math.exp(rnd.gauss(0, SHARE_SD)) for _ in range(USERS)]
    n = [0.0] * USERS; free = set(range(USERS)); left = CALLS
    while True:
        tot = sum(w[i] for i in free)
        over = [i for i in free if left * w[i] / tot > CAP]
        if not over:
            for i in free: n[i] = left * w[i] / tot
            break
        for i in over: n[i] = CAP; free.discard(i); left -= CAP
    k = [int(x) for x in n]
    for i in sorted(range(USERS), key=lambda i: k[i] - n[i])[: CALLS - sum(k)]:
        k[i] += 1
    return k


def calls(rnd, counts, days, rho, w):
    """Rows (operator, day, dB, contact, score)."""
    eff = [rnd.gauss(0, DAY_SD) for _ in range(days)]
    rows = []
    for op, n in enumerate(counts):
        shift = rnd.gauss(0, USER_SD)
        mine = rnd.sample(range(days), min(days, max(2, math.ceil(n / CALLS_PER_DAY))))
        for _ in range(n):
            d = rnd.choice(mine); db = draw_db(rnd)
            r = shift + eff[d] + rnd.gauss(0, CALL_SD)
            y = 1 if rnd.random() < sig(truth(db, r)) else 0
            ev = rho * r / R_SD + math.sqrt(1 - rho * rho) * rnd.gauss(0, 1)
            rows.append((op, d, db, y, sig(w[0] + w[1] * ev + w[2] * db / 10)))
    return rows


def per_op(rows, pred):
    by = {}
    for r, q in zip(rows, pred):
        by.setdefault(r[0], []).append((q - r[3]) ** 2)
    return mean([mean(v) for v in by.values()])


def pick(rows, rate, snr):
    """Decision 15: the better of the two rules on these rows."""
    return snr if per_op(rows, snr) < per_op(rows, rate) else rate


def today(rows):
    ops = {}
    for r in rows: ops.setdefault(r[0], []).append(r)
    all_t = tally_of(rows); n_all = len(rows); s_all = sum(r[3] for r in rows)
    rate, snr = {}, {}
    for op, mine in ops.items():
        t = {k: [v[0], v[1]] for k, v in all_t.items()}
        for r in mine: t[r[2]][0] -= 1; t[r[2]][1] -= r[3]
        rate[op] = (s_all - sum(r[3] for r in mine)) / (n_all - len(mine))
        snr[op] = snr_rule({k: v for k, v in t.items() if v[0]})
    return pick(rows, [rate[r[0]] for r in rows], [snr[r[0]][r[2]] for r in rows])


def past_only(rows, fit):
    return pick(rows, [fit[0]] * len(rows), [fit[1][r[2]] for r in rows])


def cells(rows, base):
    """Per operator: {day: [calls, score Brier sum, baseline Brier sum]}."""
    c = {}
    for r, b in zip(rows, base):
        x = c.setdefault(r[0], {}).setdefault(r[1], [0, 0.0, 0.0])
        x[0] += 1; x[1] += (r[4] - r[3]) ** 2; x[2] += (b - r[3]) ** 2
    return c


def skill(c):
    s = [sum(x[1] for x in d.values()) / sum(x[0] for x in d.values()) for d in c.values()]
    b = [sum(x[2] for x in d.values()) / sum(x[0] for x in d.values()) for d in c.values()]
    return 1 - mean(s) / mean(b)


def lower_ok(c, rnd):
    """Both one-sided 95% lower bounds of the mean per-operator gain above zero."""
    ops = list(c.values())
    gain = [(sum(x[2] for x in d.values()) - sum(x[1] for x in d.values())) / sum(x[0] for x in d.values()) for d in ops]
    k = int(0.05 * RESAMPLES)
    by_op = sorted(sum(gain[rnd.randrange(len(gain))] for _ in gain) / len(gain) for _ in range(RESAMPLES))
    if not by_op[k] > 0:
        return False
    days = sorted({d for x in ops for d in x})
    by_day = []
    for _ in range(RESAMPLES):
        times = {}
        for _ in days:
            d = days[rnd.randrange(len(days))]; times[d] = times.get(d, 0) + 1
        t = m = 0
        for x in ops:
            nn = gg = 0
            for d, v in x.items():
                f = times.get(d)
                if f: nn += f * v[0]; gg += f * (v[2] - v[1])
            if nn: t += gg / nn; m += 1
        by_day.append(t / m if m else 0)
    return sorted(by_day)[k] > 0


def judge(rows, fit, rnd):
    """(passes, the edge over the stricter baseline)."""
    cs = [cells(rows, today(rows)), cells(rows, past_only(rows, fit))]
    sk = [skill(c) for c in cs]
    return all(s >= BAR for s in sk) and all(lower_ok(c, rnd) for c in cs), min(sk)


def loo_ok(rows, fit, rnd):
    """Decision 29: the lower bounds alone, against both baselines, on these rows."""
    return all(lower_ok(c, rnd) for c in (cells(rows, today(rows)), cells(rows, past_only(rows, fit))))


def attempt(args):
    rho, w, seed = args
    rnd = random.Random(seed)
    rows = calls(rnd, shares(rnd), DAYS, rho, w)
    fit_rows = calls(rnd, [FIT_CALLS // FIT_USERS] * FIT_USERS, FIT_DAYS, rho, w)
    fit = (mean([r[3] for r in fit_rows]), snr_rule(tally_of(fit_rows)))
    ok, edge = judge(rows, fit, rnd)
    loo = ok and all(loo_ok([r for r in rows if r[0] != op], fit, rnd) for op in range(USERS))
    return ok, loo, edge


# --- the table -----------------------------------------------------------------------------

def set_spread(user_sd):
    global USER_SD, R_SD
    USER_SD = user_sd
    R_SD = math.sqrt(USER_SD**2 + DAY_SD**2 + CALL_SD**2)


def run(n, edges=EDGES):
    pop = population()
    with Pool(os.cpu_count(), initializer=set_spread, initargs=(USER_SD,)) as pool:
        cal = pool.starmap(calibrate, [(e, pop) for e in edges])
        print(f"Gate 0 power, decision 118 (operator spread {USER_SD}): bar {BAR:.0%} on each of up to {TRIES} attempts, each read at {CALLS} "
              f"counted calls from {USERS} operators; {n} attempts per edge ({n // TRIES} runs of {TRIES}).")
        print("true edge (got) | rho  | edge read, mean | one attempt  w/ d.29 | up to three  w/ d.29 | "
              "mean attempts, calls (w/ d.29)")
        for e, (rho, w, got) in zip(edges, cal):
            res = pool.map(attempt, [(rho, w, SEED * 1000 + 7919 * EDGES.index(e) + i) for i in range(n)])
            line = [f"{e:8.0%} ({got:5.1%}) | {rho:.3f} | {statistics.mean(x[2] for x in res):+6.1%}"]
            runs = [res[i:i + TRIES] for i in range(0, n - n % TRIES, TRIES)]
            for j in (0, 1):
                one = sum(x[j] for x in res) / n
                three = sum(any(x[j] for x in g) for g in runs) / len(runs)
                used = mean([next((i + 1 for i, x in enumerate(g) if x[j]), TRIES) for g in runs])
                line.append((one, three, used))
            (a1, a3, u), (b1, b3, v) = line[1], line[2]
            print(f"{line[0]}          | {a1:6.1%}  {b1:6.1%}  | {a3:6.1%}  {b3:6.1%}    | "
                  f"{u:.2f}, {u * CALLS:5.0f} ({v:.2f}, {v * CALLS:5.0f})")
            if e == 0:
                zero = (a3, b3)
        print(f"No real edge: passes in up to three attempts {zero[0]:.1%} of runs ({zero[1]:.1%} with decision 29).")


def check():
    rnd = random.Random(1)
    k = shares(rnd)
    assert sum(k) == CALLS and len(k) == USERS and max(k) <= CAP, k
    pop = population()[:6000]
    assert abs(step_for(0.0, pop)[1]) < 0.002, "no evidence must mean no edge"
    assert step_for(0.8, pop)[1] > step_for(0.4, pop)[1] > 0.01, "the edge grows with the evidence"
    w0 = step_for(0.0, pop)[0]; w9 = step_for(0.9, pop)[0]
    fitrows = calls(rnd, [20] * 15, FIT_DAYS, 0.0, w0)
    fit = (mean([r[3] for r in fitrows]), snr_rule(tally_of(fitrows)))
    assert not judge(calls(rnd, shares(rnd), DAYS, 0.0, w0), fit, rnd)[0], "no edge must fail"
    assert judge(calls(rnd, shares(rnd), DAYS, 0.9, w9), fit, rnd)[0], "a large edge must pass"
    c = {0: {0: [2, 0.0, 1.0]}, 1: {1: [2, 0.0, 1.0]}}
    assert lower_ok(c, rnd) and not lower_ok({0: {0: [2, 1.0, 0.0]}, 1: {1: [2, 1.0, 0.0]}}, rnd)
    print("check: ok")


if __name__ == "__main__":
    n = int(next((a for a in sys.argv[1:] if a.isdigit()), 600))
    if "--check" in sys.argv:
        check()
    elif "--spread" in sys.argv:
        set_spread(2 * USER_SD)
        run(n, (0.0, 0.04, 0.06, 0.08))
    else:
        run(n)
