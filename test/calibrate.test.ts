import { describe, expect, it } from "vitest";
import { cellMedian, fit, type Report } from "../src/calibrate";

// A made-up band: 6 cells, 40 senders and 40 receivers spread over them, known terms.
function world(seed = 1) {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const cells = ["A", "B", "C", "D", "E", "F"];
  const station = (p: string, i: number) => ({ call: `${p}${i}`, cell: cells[i % cells.length]!, term: gauss() * 6 });
  const senders = Array.from({ length: 40 }, (_, i) => station("S", i));
  const receivers = Array.from({ length: 40 }, (_, i) => station("R", i));
  const loss = new Map<string, number>();
  const pathLoss = (a: string, b: string, w: number) => {
    const k = [a, b].sort().join() + w;
    if (!loss.has(k)) loss.set(k, 10 + gauss() * 5);
    return loss.get(k)!;
  };
  const truth = (s: (typeof senders)[0], r: (typeof receivers)[0], w: number) => s.term - r.term - pathLoss(s.cell, r.cell, w);
  const reports: Report[] = [];
  const answers: number[] = [];
  for (let w = 0; w < 3; w++)
    for (const s of senders)
      for (const r of receivers) {
        if (rnd() < 0.5) continue;
        reports.push({ sender: s.call, receiver: r.call, senderCell: s.cell, receiverCell: r.cell, window: w, snr: truth(s, r, w) + gauss() * 2 });
        answers.push(truth(s, r, w));
      }
  return { reports, answers, rnd };
}

const rms = (errors: number[]) => Math.sqrt(errors.reduce((a, e) => a + e * e, 0) / errors.length);

describe("fit", () => {
  it("predicts held-out reports to about the noise in them, and better than the cell-pair median", () => {
    const { reports, rnd } = world();
    const train = reports.filter(() => rnd() < 0.8);
    const held = reports.filter((r) => !train.includes(r));
    const model = fit(train);
    const median = cellMedian(train);
    const modelError = rms(held.map((r) => model.predict(r) - r.snr));
    const medianError = rms(held.map((r) => median(r) - r.snr));
    expect(modelError).toBeLessThan(2.6);
    expect(medianError).toBeGreaterThan(6);
  });

  it("shrugs off a few wild reports", () => {
    const { reports, answers } = world(7);
    const dirty = reports.map((r, k) => (k % 25 === 0 ? { ...r, snr: r.snr + 60 } : r));
    const model = fit(dirty);
    expect(rms(reports.map((r, k) => model.predict(r) - answers[k]!))).toBeLessThan(1.5);
  });

  it("falls back to the path alone for a station it has never seen", () => {
    const { reports } = world(3);
    const model = fit(reports);
    const r = reports[0]!;
    const known = model.predict(r);
    const unknown = model.predict({ ...r, sender: "NEW1", receiver: "NEW2" });
    expect(Number.isFinite(unknown)).toBe(true);
    expect(unknown).not.toBe(known);
    expect(model.predict({ ...r, sender: "NEW1", receiver: "NEW2", senderCell: "ZZ", receiverCell: "YY" })).toBeCloseTo(model.mean, 5);
  });

  it("lets receivers new in the last window move a rarely heard station far less than receivers with a history", () => {
    const { reports } = world(5);
    const honest = fit(reports);
    const last = reports.filter((r) => r.window === 2);
    const at = (receiver: string) => last.find((r) => r.receiver === receiver)!;
    // A station three receivers heard once, at what the model expects.
    const rare = ["R1", "R2", "R3"].map((rx) => {
      const q = { ...at(rx), sender: "RARE", senderCell: "A" };
      return { ...q, snr: honest.predict(q) };
    });
    // Six receivers that each copy a real one's reports and say RARE was 20 dB stronger.
    const fake = ["R4", "R5", "R6", "R7", "R8", "R9"].flatMap((rx, i) => [
      ...last.filter((r) => r.receiver === rx).map((r) => ({ ...r, receiver: `FAKE${i}` })),
      { ...rare[i % 3]!, receiver: `FAKE${i}`, receiverCell: at(rx).receiverCell, snr: rare[i % 3]!.snr + 20 },
    ]);
    const data = [...reports, ...rare, ...fake];
    const undefended = fit(data, { witnessWindows: 1 }).strength("RARE")!;
    const defended = fit(data).strength("RARE")!;
    expect(undefended).toBeGreaterThan(5);
    expect(defended).toBeLessThan(undefended / 2);
  });

  it("weighs every receiver fully when each was seen in every window the data has", () => {
    const { reports } = world(9);
    const q = reports[10]!;
    expect(fit(reports, { witnessWindows: 8 }).predict(q)).toBe(fit(reports, { witnessWindows: 1 }).predict(q));
  });

  it("can keep the two directions of a path apart", () => {
    const base = { sender: "S", receiver: "R", window: 0 };
    const reports: Report[] = [];
    for (let i = 0; i < 30; i++) {
      reports.push({ ...base, sender: `S${i}`, receiver: `R${i % 5}`, senderCell: "A", receiverCell: "B", snr: -5 });
      reports.push({ ...base, sender: `T${i}`, receiver: `Q${i % 5}`, senderCell: "B", receiverCell: "A", snr: -15 });
    }
    const oneWay = fit(reports, { directed: true });
    const ab = oneWay.predict({ ...base, sender: "X", receiver: "Y", senderCell: "A", receiverCell: "B" });
    const ba = oneWay.predict({ ...base, sender: "X", receiver: "Y", senderCell: "B", receiverCell: "A" });
    expect(ab - ba).toBeGreaterThan(5);
    const bothWays = fit(reports);
    expect(bothWays.predict({ ...base, sender: "X", receiver: "Y", senderCell: "A", receiverCell: "B" }))
      .toBeCloseTo(bothWays.predict({ ...base, sender: "X", receiver: "Y", senderCell: "B", receiverCell: "A" }), 5);
  });
});

describe("cellMedian", () => {
  it("gives the median for the pair of cells in that window, then for the pair, then for everything", () => {
    const r = (senderCell: string, receiverCell: string, window: number, snr: number): Report =>
      ({ sender: "S", receiver: "R", senderCell, receiverCell, window, snr });
    const median = cellMedian([r("A", "B", 0, -10), r("A", "B", 0, -12), r("A", "B", 0, 3), r("A", "B", 1, -20), r("C", "D", 0, 0)]);
    expect(median(r("A", "B", 0, 0))).toBe(-10);
    expect(median(r("A", "B", 5, 0))).toBe(-11);
    expect(median(r("E", "F", 0, 0))).toBe(-10);
  });
});
