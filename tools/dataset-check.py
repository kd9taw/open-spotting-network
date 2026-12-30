#!/usr/bin/env python3
"""The independent check of one month of the open dataset (decision 246): written from the rules'
text, sharing no code with tools/dataset-month.mjs, which it judges. Standard library only.

  python3 -I tools/dataset-check.py <out dir> [--capture data/capture] [--bucket data/bucket]
      [--spacewx data/spacewx] [--days YYYY-MM-DD,...] [--jobs 3]

Of the whole month:
  1. SHA256SUMS and manifest.json against the files, and each table's licence.
  2. coverage: every hour from the capture's rows.
  3. Floors; an open ledger row is a published cell, and the other way round.
  4. reliability: every row recounted from the ledger and this program's own coverage.
  5. forecast_bands: every row from the kept forecasts. spacewx: every row from the snapshots.
  6. No callsign heard or hearing in the month's capture, and no locator finer than a field, in any file.
Of --days (two at random unless named):
  7. Reports of every row, every hour; three hours recounted whole (stations, pairs, mutual, SNR
     spread, floor, one-half rule, world rows, ledger); "open" of two forecasts from the capture.
Prints counts only, never a callsign. Exit 0 only if everything passes."""
import argparse, bisect, csv, datetime as dt, gzip, hashlib, itertools, json, math, os, random, re, statistics, sys
from collections import Counter, defaultdict
from multiprocessing import Pool

FULL_HOURS = (3, 12, 21)
FORECAST_ENDS = (12 * 3600, 19 * 3600 + 1800)
BANDS = ["2200m", "630m", "160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m", "4m", "2m", "70cm", "23cm"]
NOW_BANDS = ["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m"]
GRACE = 600
F = 18 * 18
AMATEUR = re.compile(r"^(?![0-9]{2})(?!.*[0-9]{6})[A-Z0-9]{1,3}[0-9][A-Z0-9]*[A-Z]$")
SUFFIX = re.compile(r"-[A-Z0-9]+(?=/|$)")
FIELD = re.compile(r"^[A-Ra-r]{2}")
LOC4 = re.compile(r"^[A-Ra-r]{2}[0-9]{2}")
WORD = re.compile(r"[A-Za-z0-9/]*[A-Za-z][A-Za-z0-9/]*(?:-[A-Za-z0-9]+)*")
# The README's credit and contact lines name the feed's operator, as its page asks, and the owner.
ALLOWED = {"M0LTE", "KD9TAW"}

ok = True


def say(name, good, text):
    global ok
    ok &= bool(good)
    print(f"{'PASS' if good else 'FAIL'}  {name}: {text}", flush=True)


def unix(text):
    return int(dt.datetime.fromisoformat(text.replace("Z", "")).replace(tzinfo=dt.timezone.utc).timestamp())


def field(f):
    return chr(65 + f // 18) + chr(65 + f % 18)


_station = {}


def station(call):
    """One operator's station: receiver suffixes off, and of a call's parts the longest that is shaped like one."""
    got = _station.get(call)
    if got is None:
        parts = SUFFIX.sub("", call.upper()).split("/")
        shaped = [p for p in parts if AMATEUR.match(p)]
        if shaped:
            got = max(reversed(shaped), key=len)  # the last of the longest
        else:
            got = max(parts, key=len)  # the first of the longest
        _station[call] = got
    return got


def side(m):
    return len(m) >= 5 and max(m.values()) <= 0.5 * sum(m.values())


# ---- The whole month's capture: how many reports each row holds, read one by one, and callsigns. ----

def skim(job):
    capture, names = job
    lines, calls = [], set()
    for name in names:
        with gzip.open(f"{capture}/{name}", "rt", encoding="utf-8") as f:
            reports = json.loads("[" + ",".join(l for l in f if l.strip()) + "]")
        lines.append((int(name[:-3]), len(reports)))
        for s in reports:
            calls.add(s["senderCall"])
            calls.add(s["receiverCall"])
    return lines, calls


def whole(start, rows):
    """The coverage row of the hour from `start` (ms): rows are (stored ms, reports), sorted."""
    end = start + 3_600_000
    times = [t for t, _ in rows]
    edges = [start] + times + [end]
    hole = max(b - a for a, b in zip(edges, edges[1:]))
    before = [0] + list(itertools.accumulate(n for _, n in rows))
    # Reports of the 300 s before a moment, that moment's own row left out: least just before a row, or at the end.
    quiet = min(before[bisect.bisect_left(times, t)] - before[bisect.bisect_left(times, t - 300_000)]
                for t in times + [end + 1] if t - 300_000 > start)
    return [len(rows), hole // 1000, quiet, before[-1], int(hole <= 300_000 and quiet >= 5000)]


# ---- One day, from its reports. ----

def work(job):
    capture, names, day0 = job
    ends = [day0 + e for e in FORECAST_ENDS]
    cell, detail = Counter(), []
    windows = [defaultdict(lambda: (Counter(), Counter())) for _ in ends]
    for name in names:
        at = int(name[:-3])
        with gzip.open(f"{capture}/{name}", "rt", encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                s = json.loads(line)
                sg, rg = s.get("senderGrid") or "", s.get("receiverGrid") or ""
                for w, e in zip(windows, ends):
                    if (e - 3600) * 1000 <= at < e * 1000 and s["mode"] == "FT8" and s["band"] in NOW_BANDS and LOC4.match(sg) and LOC4.match(rg):
                        c = w[(s["band"], sg[:2].upper(), rg[:2].upper())]
                        c[0][station(s["senderCall"])] += 1
                        c[1][station(s["receiverCall"])] += 1
                rx = s["rxTime"]
                h = int(rx // 3600) * 3600
                if not day0 <= rx < day0 + 86400 or (h + 3600 + GRACE) * 1000 <= at:
                    continue
                band, mode = s["band"] if s["band"] in BANDS else "other", str(s["mode"])
                cell[(h, band, mode, "*", "*")] += 1
                pair = (sg[:2].upper(), rg[:2].upper()) if FIELD.match(sg) and FIELD.match(rg) else None
                if pair:
                    cell[(h, band, mode, *pair)] += 1
                if (h - day0) // 3600 in FULL_HOURS:
                    snr = s.get("snrDb")
                    snr = snr if isinstance(snr, (int, float)) and math.isfinite(snr) else None
                    detail.append((h, band, mode, pair, station(s["senderCall"]), station(s["receiverCall"]), snr))
    return cell, detail, [dict(w) for w in windows]


def spread(values):
    values = sorted(values)
    if not values:
        return ["", "", ""]
    return [values[max(1, math.ceil(p * len(values))) - 1] for p in (0.1, 0.5, 0.9)]


def recount(spots):
    """One hour's rows and ledger rows, from its reports."""
    groups = defaultdict(lambda: defaultdict(list))
    for h, band, mode, pair, snd, rcv, snr in spots:
        groups[(h, band, mode)][pair].append((snd, rcv, snr))
    rows, ledger = {}, {}
    for key, cells in groups.items():
        def passes(xs):
            return side(Counter(x[0] for x in xs)) and side(Counter(x[1] for x in xs))
        published = {p: xs for p, xs in cells.items() if p and passes(xs)}
        seen = {(x[0], x[1]) for xs in published.values() for x in xs}

        def row(xs):
            pairs = {(x[0], x[1]) for x in xs}
            # A half goes up.
            dbs = [math.floor(x[2] + 0.5) for x in xs if x[2] is not None]
            return [len(xs), len({x[0] for x in xs}), len({x[1] for x in xs}), len(pairs), sum((b, a) in seen for a, b in pairs)] + spread(dbs)
        for p, xs in published.items():
            rows[(*key, *p)] = row(xs)
        world = [x for xs in cells.values() for x in xs]
        rest = [x for p, xs in cells.items() if p not in published for x in xs]
        if passes(world) and (not rest or passes(rest)):
            rows[(*key, "*", "*")] = row(world)
        if key[1] != "other" and key[2] in ("FT8", "FT4"):
            sending = {p[0] for p, xs in cells.items() if p and len({x[0] for x in xs}) >= 5}
            receiving = {p[1] for p, xs in cells.items() if p and len({x[1] for x in xs}) >= 5}
            for a, b in itertools.product(sending, receiving):
                ledger[(*key, a, b)] = int((a, b) in published)
    return rows, ledger


# ---- Reading the dataset. ----

def table(folder, name):
    path = f"{folder}/{name}"
    return gzip.open(path, "rt", encoding="utf-8", newline="") if name.endswith(".gz") else open(path, encoding="utf-8", newline="")


def rows_of(folder, name):
    with table(folder, name) as f:
        yield from csv.DictReader(f)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("folder")
    p.add_argument("--capture", default="data/capture")
    p.add_argument("--bucket", default="data/bucket")
    p.add_argument("--spacewx", default="data/spacewx")
    p.add_argument("--days")
    p.add_argument("--jobs", type=int, default=3)
    a = p.parse_args()

    # 1. The files are what the lists say.
    sums = dict(reversed(l.split("  ")) for l in open(f"{a.folder}/SHA256SUMS").read().splitlines())
    held = sorted(f for f in os.listdir(a.folder) if f != "SHA256SUMS")
    digest = {f: hashlib.sha256(open(f"{a.folder}/{f}", "rb").read()).hexdigest() for f in held}
    say("1a checksums", digest == sums, f"{len(held)} files, {len(sums)} listed")
    manifest = json.load(open(f"{a.folder}/manifest.json"))
    name = {f["table"]: f["name"] for f in manifest["files"]}
    begins = {f["table"]: f["from"] and unix(f["from"]) for f in manifest["files"]}
    wrong = 0
    for f in manifest["files"]:
        with table(a.folder, f["name"]) as t:
            n = sum(1 for _ in t) - 1
        wrong += (n, os.path.getsize(f"{a.folder}/{f['name']}"), digest[f["name"]]) != (f["rows"], f["bytes"], f["sha256"])
    say("1b manifest", not wrong and len(name) == 6, f"{len(name)} tables, {wrong} not as described")
    # OSN's own tables are CC BY 4.0; NOAA's readings are not OSN's to license.
    claimed = {f["table"]: f.get("licence") for f in manifest["files"]}
    right = {t: "public domain (NOAA)" if t == "spacewx" else "CC BY 4.0" for t in ("hourly", "ledger", "reliability", "forecast_bands", "coverage", "spacewx")}
    say("1c licences", claimed == right, f"{len(claimed)} tables, {sum(claimed.get(t) != right.get(t) for t in claimed | right)} not as they should be")
    # The ledger's rule 2 counts paths within one area too; 1 is the private daily record's.
    rules = {"hourly": 1, "ledger": 2, "reliability": 1, "forecast_bands": 1, "coverage": 1, "spacewx": 1}
    off = sum(r["v"] != str(rules[t]) for t in ("hourly", "ledger", "reliability", "forecast_bands") for r in rows_of(a.folder, name[t]))
    said = {f["table"]: f.get("rule") for f in manifest["files"]}
    say("1d versions", said == rules and not off, f"{sum(said.get(t) != rules[t] for t in rules)} tables and {off} rows of another rule")
    start, end = unix(manifest["from"]), unix(manifest["to"])
    names = sorted(n for n in os.listdir(a.capture) if re.fullmatch(r"\d+\.gz", n))

    # 2. Coverage.
    inside = [n for n in names if start * 1000 <= int(n[:-3]) < end * 1000]
    lines, calls = [], set()
    with Pool(a.jobs) as pool:
        for l, c in pool.imap_unordered(skim, [(a.capture, inside[i:i + 200]) for i in range(0, len(inside), 200)]):
            lines += l
            calls |= c
    lines.sort()
    times = [t for t, _ in lines]
    mine = {}
    for h in range(start, end, 3600):
        mine[h] = whole(h * 1000, lines[bisect.bisect_left(times, h * 1000):bisect.bisect_left(times, (h + 3600) * 1000)])
    theirs = {int(r["hour"]): [int(r[k]) for k in ("capture_rows", "longest_hole_s", "quietest_300s", "reports_received", "full")] for r in rows_of(a.folder, name["coverage"])}
    full = {h for h, r in mine.items() if r[4]}
    say("2 coverage", mine == theirs, f"{len(mine)} hours recounted, {len(theirs)} in the file, {sum(mine.get(h) != theirs.get(h) for h in mine | theirs)} differ; {len(mine) - len(full)} not full")

    # 3. Floors, and the ledger against the hourly table. 4. Reliability.
    published, low, cells, hours_in = set(), 0, 0, set()
    for r in rows_of(a.folder, name["hourly"]):
        cells += 1
        hours_in.add(int(r["hour"]))
        low += int(r["senders"]) < 5 or int(r["receivers"]) < 5
        if r["from"] != "*" and r["band"] != "other":
            published.add((r["hour"], r["band"], r["mode"], r["from"], r["to"]))
    say("3a floor of 5", not low, f"{cells} rows, {low} under it")
    say("3b hours", full <= hours_in and all(start <= h < end for h in hours_in), f"{len(hours_in)} hours have rows, {len(full - hours_in)} full hours have none")
    opened = orphan = closed = 0
    days = defaultdict(lambda: [0, 0])
    groups = defaultdict(lambda: (set(), set(), set()))
    for r in rows_of(a.folder, name["ledger"]):
        key = (r["hour"], r["band"], r["mode"], r["from"], r["to"])
        for held, x in zip(groups[key[:3]], (key[3], key[4], key[3:])):
            held.add(x)
        if r["open"] == "1":
            opened += 1
            orphan += key not in published
        else:
            closed += 1
            orphan += key in published
        if int(r["hour"]) in full:
            d = days[(*key[1:], int(r["hour"]) // 3600 % 24)]
            d[0] += 1
            d[1] += r["open"] == "1"
    say("3c ledger", not orphan and opened == len(published), f"{opened} open and {closed} not; {len(published)} published cells; {orphan} disagree")
    # Every sending area of an hour, band and mode with every receiving one, itself included.
    gaps = sum(len(s) * len(t) != len(both) for s, t, both in groups.values())
    say("3d every pair", not gaps, f"{len(groups)} hours of a band and mode, {gaps} without a row for every pair")
    z = statistics.NormalDist().inv_cdf(0.95)
    diff = n = 0
    span = (end - start) // 86400
    for r in rows_of(a.folder, name["reliability"]):
        n += 1
        m, o = days.get((r["band"], r["mode"], r["from"], r["to"], int(r["utc_hour"])), [0, 0])
        good = [m, o] == [int(r["measured_days"]), int(r["open_days"])] and 0 < m <= span and o <= m and r["month"] == manifest["month"]
        if good:
            # Wilson's ends are the shares q with (o/m - q)^2 = z^2 q (1 - q) / m.
            A, B, C = 1 + z * z / m, -(2 * o / m + z * z / m), (o / m) ** 2
            root = math.sqrt(max(0, B * B - 4 * A * C))
            good = all(abs(x - float(y)) <= 0.000501 for x, y in (((-B - root) / (2 * A), r["low90"]), ((-B + root) / (2 * A), r["high90"])))
        diff += not good
    say("4 reliability", not diff and n == len(days), f"{n} rows, {len(days)} recounted, {diff} differ")

    # 5. Forecasts and space weather, every row.
    issued = {}
    root = f"{a.bucket}/issued/v1/bands"
    for d in os.listdir(root):
        for f in os.listdir(f"{root}/{d}"):
            issued[int(f.split(".")[0])] = f"{root}/{d}/{f}"
    held = {}

    def doc(t):
        if t not in held:
            held[t] = json.loads(gzip.open(issued[t]).read()) if t in issued else None
        return held[t]
    text = lambda x: "" if x is None else str(int(x)) if isinstance(x, bool) else str(x)
    n = diff = 0
    with table(a.folder, name["forecast_bands"]) as f:
        next(f)
        for t in sorted(t for t in issued if start <= t < end):
            now, later = doc(t), doc(t + 3600)
            then = {c[0]: c[1] for c in later["cells"]} if later and later["measured"] else None
            for c, is_open, nxt, usual, of in now["cells"]:
                want = f'{now["v"]},{t},{NOW_BANDS[c // F // F]},{field(c // F % F)},{field(c % F)},{int(now["measured"])},{text(is_open)},{text(nxt)},{usual},{of},{"" if then is None else int(bool(then.get(c)))}\n'
                n += 1
                diff += next(f, "") != want
            for k in [k for k in held if k <= t]:
                del held[k]
        extra = sum(1 for _ in f)
    first = min((t for t in issued if start <= t < end), default=None)
    say("5a forecasts", not diff and not extra and begins["forecast_bands"] == first, f"{n} rows from the kept forecasts, {diff} differ, {extra} more in the file")
    kp, xray = {}, {}
    for d in sorted(d for d in os.listdir(a.spacewx) if re.fullmatch(r"\d{4}-\d\d-\d\d", d)):
        for f in sorted(os.listdir(f"{a.spacewx}/{d}")):
            taken = unix(d) + int(f[:2]) * 3600 + int(f[2:4]) * 60
            if not start <= taken < end + 12 * 3600 or f[5:-8] not in ("kp", "xray6h"):
                continue
            try:
                got = json.loads(gzip.open(f"{a.spacewx}/{d}/{f}").read())
            except (EOFError, OSError, ValueError):
                continue
            for r in got:
                t = unix(r["time_tag"])
                if start <= t < end and f[5:-8] == "kp" and r["Kp"] is not None:
                    kp[t] = r["Kp"]
                elif start <= t < end and r.get("energy") == "0.1-0.8nm" and r["flux"] is not None:
                    xray[t] = r["flux"]
    peak = defaultdict(list)
    for t, flux in xray.items():
        peak[t // 3600 * 3600].append(flux)
    want = [(t, "kp", float(v)) for t, v in sorted(kp.items())] + [(t, "xray_long_peak", float(f"{max(v):.3e}")) for t, v in sorted(peak.items())]
    have = [(unix(r["time"]), r["quantity"], float(r["value"])) for r in rows_of(a.folder, name["spacewx"])]
    say("5b space weather", want == have and begins["spacewx"] == min((t for t, _, _ in want), default=None), f"{len(kp)} Kp and {len(peak)} X-ray hours from the snapshots, {len(have)} rows in the file")

    # 6. No callsign, no finer locator.
    calls = {c.upper() for c in calls}
    calls |= {station(c) for c in calls}
    hits, locators, words = 0, 0, 0
    # Some stations sign as "FT8" or "NONE". A word a table must hold is no leak there: a band, a mode, a
    # field or its header's own; nor is a word of the prose that no digit makes a callsign.
    vocabulary = {b.upper() for b in BANDS} | {"FT8", "FT4", "OTHER"} | {field(f) for f in range(F)}
    for f in sorted(os.listdir(a.folder)):
        found = set()
        with table(a.folder, f) as t:
            while chunk := t.read(1 << 24):
                found.update(WORD.findall(chunk + t.readline()))
        found = {w.upper() for w in found}
        words += len(found)
        same = found & calls
        if f in name.values():
            with table(a.folder, f) as t:
                bad = same - vocabulary - set(next(t).strip().upper().split(","))
        else:
            bad = {w for w in same if re.search("[0-9]", w)} - vocabulary - ALLOWED
        if same - bad:
            print(f"      {f}: also a callsign in the capture, and a word this file may hold: {sorted(same - bad)}", flush=True)
        if bad:
            print(f"      {f}: {len(bad)} words are a callsign of the capture", flush=True)
        hits += len(bad)
        locators += sum(bool(re.fullmatch(r"[A-R]{2}[0-9]{2}([A-X]{2})?", w)) for w in found)
    say("6a no callsign of the month", not hits, f"{words} distinct words against {len(calls)} callsign forms: {hits} in common, apart from the credit's and the contact's")
    say("6b no locator finer than a field", not locators, f"{locators} found")

    # 7. Whole days from their reports.
    every = [dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%d") for t in range(start, end, 86400)]
    for day in a.days.split(",") if a.days else sorted(random.sample(every, min(2, len(every)))):
        d0 = unix(day)
        mine = [n for n in names if (d0 - 300) * 1000 <= int(n[:-3]) < (d0 + 86400 + GRACE) * 1000]
        cell, detail, windows = Counter(), [], [{} for _ in FORECAST_ENDS]
        with Pool(a.jobs) as pool:
            for c, d, w in pool.imap_unordered(work, [(a.capture, mine[i::a.jobs], d0) for i in range(a.jobs)]):
                cell.update(c)
                detail += d
                for into, part in zip(windows, w):
                    for k, (s, r) in part.items():
                        had = into.setdefault(k, (Counter(), Counter()))
                        had[0].update(s)
                        had[1].update(r)
        key = lambda r: (int(r["hour"]), r["band"], r["mode"], r["from"], r["to"])
        hourly = {key(r): [r[k] for k in ("reports", "senders", "receivers", "pairs", "mutual", "snr10", "snr50", "snr90")] for r in rows_of(a.folder, name["hourly"]) if d0 <= int(r["hour"]) < d0 + 86400}
        ledger = {key(r): int(r["open"]) for r in rows_of(a.folder, name["ledger"]) if d0 <= int(r["hour"]) < d0 + 86400}
        diff = sum(cell[k] != int(v[0]) for k, v in hourly.items())
        say(f"7a {day} reports", hourly and not diff, f"{len(hourly)} rows, {diff} differ; {sum(v for k, v in cell.items() if k[3] == '*')} reports in the day")
        for h in FULL_HOURS:
            t = d0 + h * 3600
            rows, led = recount([x for x in detail if x[0] == t])
            rows = {k: [str(x) for x in v] for k, v in rows.items()}
            have, lhave = {k: v for k, v in hourly.items() if k[0] == t}, {k: v for k, v in ledger.items() if k[0] == t}
            say(f"7b {day} {h:02d}Z", rows == have and led == lhave, f"{len(have)} rows and {len(lhave)} ledger rows, {len(rows)} and {len(led)} recounted, "
                f"{sum(rows.get(k) != have.get(k) for k in rows | have)} and {sum(led.get(k) != lhave.get(k) for k in led | lhave)} differ")
        for e, w in zip(FORECAST_ENDS, windows):
            kept = doc(d0 + e)
            if not kept or not kept["measured"]:
                print(f"      7c {day}: no measured forecast kept at {e // 3600:02d}:{e % 3600 // 60:02d}Z, not compared", flush=True)
                continue
            theirs = {(NOW_BANDS[c[0] // F // F], field(c[0] // F % F), field(c[0] % F)) for c in kept["cells"] if c[1]}
            mine_open = {k for k, (s, r) in w.items() if side(s) and side(r)}
            say(f"7c {day} open at {e // 3600:02d}:{e % 3600 // 60:02d}Z", theirs == mine_open, f"{len(theirs)} cells by the kept forecast, {len(mine_open)} recounted, {len(theirs ^ mine_open)} differ")
    print("ALL PASS" if ok else "SOME FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
