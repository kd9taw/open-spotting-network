#!/usr/bin/env python3
"""Reproduces the volume table in docs/spec.md ("Transport and relays").

It measures the size of an rx.bundle in several encodings, then projects daily
volume for a number of receiver-bands listening to FT8 around the clock.

What is measured, and what is assumed:

- The envelope carries v, kind, pub, ts, body and sig. It leaves out id, which
  a relay can recompute from the other fields. The script prints what sending
  id would add.
- The spec's figures use CBOR with integer keys in cbor2's default encoding.
  The deterministic encoding the spec proposes is measured beside it.
- The size of one decode is the mean over many random bundles holding a
  plausible mix of FT8 messages.
- 15 decodes per bundle is a placeholder until phase 0 measures the real figure.

Needs: pip install cbor2
Run:   python3 tools/sizing.py
"""
import calendar
import datetime
import json
import random

import cbor2

DECODES_PER_BUNDLE = 15                 # placeholder, see docs/spec.md open questions
SLOT_SECONDS = 15                       # FT8
SCENARIOS = (1_000, 10_000, 30_000)     # receiver-bands listening
SAMPLE_BUNDLES = 2_000                  # bundles averaged for the per-decode size

CALLS = ["K1ABC", "W9XYZ", "JA1ZZZ", "DL1ABC", "G4XYZ", "VK2ABC",
         "PY2ZZ", "EA4AA", "SM5XYZ", "ZS6ABC", "VE3AB", "F5ABC"]
GRIDS = ["FN42", "EN61", "PM95", "JO62", "IO91", "QF56",
         "GG66", "IN80", "JO89", "KG33", "FN03", "JN18"]


def message(rng):
    """A plausible mix of FT8 message types."""
    r = rng.random()
    a, b = rng.sample(CALLS, 2)
    if r < 0.30:
        return f"CQ {a} {rng.choice(GRIDS)}"
    if r < 0.55:
        return f"{a} {b} {rng.choice(GRIDS)}"
    if r < 0.80:
        return f"{a} {b} {rng.choice(['-', '+'])}{rng.randint(1, 24):02d}"
    if r < 0.90:
        return f"{a} {b} RR73"
    return f"{a} {b} 73"


def bundle(rng, n, ts, with_id=False):
    """An rx.bundle with n decodes, with the field names of the spec's JSON view."""
    dec = [{"df": rng.randint(200, 2900),            # Hz offset
            "snr": rng.randint(-24, 10),             # dB
            "dt": round(rng.uniform(-1, 1.5), 1),    # seconds
            "msg": message(rng)}
           for _ in range(n)]
    body = {"band": "20m", "dial": 14074000, "mode": "FT8", "rxgrid": "FN31",
            "nf": -62.0, "txing": False, "dec": dec}
    env = {"v": 1, "kind": "rx.bundle", "pub": bytes(32), "ts": ts, "body": body}
    if with_id:
        env["id"] = bytes(32)
    env["sig"] = bytes(64)
    return env


def int_keys(obj):
    """Replace each map's text keys with 0, 1, 2 and so on, in field order."""
    if isinstance(obj, dict):
        return {i: int_keys(v) for i, v in enumerate(obj.values())}
    if isinstance(obj, list):
        return [int_keys(v) for v in obj]
    return obj


ENCODINGS = {
    "CBOR, integer keys": lambda b: cbor2.dumps(int_keys(b)),
    "CBOR, integer keys, deterministic": lambda b: cbor2.dumps(int_keys(b), canonical=True),
    "CBOR, text keys": lambda b: cbor2.dumps(b),
    "JSON view, bytes as hex": lambda b: json.dumps(
        b, default=bytes.hex, separators=(",", ":")).encode(),
}


def measure(encode, ts, with_id=False):
    """Return (bytes in an empty bundle, mean bytes each decode adds)."""
    rng = random.Random(7)      # the same bundles for every encoding
    empty = len(encode(bundle(rng, 0, ts, with_id)))
    full = sum(len(encode(bundle(rng, DECODES_PER_BUNDLE, ts, with_id)))
               for _ in range(SAMPLE_BUNDLES)) / SAMPLE_BUNDLES
    return empty, (full - empty) / DECODES_PER_BUNDLE


def main():
    ts = calendar.timegm(datetime.datetime(2026, 12, 4).timetuple()) * 1000

    print("Size of an rx.bundle, in bytes")
    print(f"{'encoding':<36}{'empty':>7}{'per decode':>12}{DECODES_PER_BUNDLE:>6} decodes")
    sizes = {}
    for name, encode in ENCODINGS.items():
        empty, per_decode = measure(encode, ts)
        sizes[name] = (empty, per_decode)
        print(f"{name:<36}{empty:>7}{per_decode:>12.1f}"
              f"{empty + per_decode * DECODES_PER_BUNDLE:>14.0f}")

    first = next(iter(ENCODINGS))
    empty, per_decode = sizes[first]
    with_id, _ = measure(ENCODINGS[first], ts, with_id=True)
    print(f"Sending id as well adds {with_id - empty} bytes to every bundle.")

    slots_per_day = 86_400 // SLOT_SECONDS
    print()
    print(f"Daily volume: {first}, {DECODES_PER_BUNDLE} decodes per bundle, "
          f"{slots_per_day:,} slots a day")
    print(f"{'receiver-bands':>15}{'bundles/s':>11}{'decodes/day':>14}{'GB/day':>9}")
    for rb in SCENARIOS:
        bundles = rb * slots_per_day
        decodes = bundles * DECODES_PER_BUNDLE
        gb = (bundles * empty + decodes * per_decode) / 1e9
        print(f"{rb:>15,}{rb / SLOT_SECONDS:>11,.0f}{decodes / 1e6:>12,.0f} M{gb:>9.1f}")


if __name__ == "__main__":
    main()
