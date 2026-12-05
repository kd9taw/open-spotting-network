// The calibration of the band model: SNR = T(sender) - N(receiver) - L(path) + noise.
// T is a sender's strength, N a receiver's noise, L the loss between two cells in one
// window of time. Only differences mean anything: without power reports the scale is
// set by convention, here by pulling every term towards zero around the band's mean.
// Nothing in this file knows about Cloudflare, so it runs offline and in a Worker alike.

export interface Report {
  sender: string;
  receiver: string;
  senderCell: string;
  receiverCell: string;
  /** Which stretch of time the report falls in. The caller chooses the length. */
  window: number;
  snr: number;
}

export interface FitOptions {
  /** Keep A-to-B apart from B-to-A. Default false: path loss is taken as the same both ways. */
  directed?: boolean;
  /** How many reports' worth of pull towards zero each term gets. Default 3. */
  shrink?: number;
  /** A residual counts for no more than this many dB, so wild reports do little. Default 8. */
  clip?: number;
  passes?: number;
  /**
   * A receiver's reports count fully once it has reported in this many windows, or in
   * every window the reports cover if there are fewer; before that each counts as a
   * fraction of a report, the windows it was seen in over the windows needed. Many
   * receivers that appear at once then cannot outvote a few that have been heard for a
   * while. It does nothing against false receivers that report honestly for that long
   * first. Default 8 (four hours of half-hour windows); 1 turns it off.
   */
  witnessWindows?: number;
}

export interface Model {
  mean: number;
  predict(r: Omit<Report, "snr">): number;
  strength(sender: string): number | undefined;
  noise(receiver: string): number | undefined;
  loss(r: Pick<Report, "senderCell" | "receiverCell" | "window">): number | undefined;
}

const pathKey = (a: string, b: string, directed: boolean) => (directed || a <= b ? `${a}>${b}` : `${b}>${a}`);

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

class Index {
  private ids = new Map<string, number>();
  of(key: string): number {
    let id = this.ids.get(key);
    if (id === undefined) this.ids.set(key, (id = this.ids.size));
    return id;
  }
  find(key: string): number | undefined {
    return this.ids.get(key);
  }
  get size(): number {
    return this.ids.size;
  }
}

export function fit(reports: Report[], o: FitOptions = {}): Model {
  const directed = o.directed ?? false, shrink = o.shrink ?? 3, clip = o.clip ?? 8, passes = o.passes ?? 20;
  const witnessWindows = o.witnessWindows ?? 8;
  const n = reports.length;
  const senders = new Index(), receivers = new Index(), paths = new Index(), windows = new Index();
  const s = new Uint32Array(n), r = new Uint32Array(n), p = new Uint32Array(n), w = new Uint32Array(n);
  const y = new Float32Array(n);
  reports.forEach((rep, k) => {
    const path = pathKey(rep.senderCell, rep.receiverCell, directed);
    s[k] = senders.of(rep.sender);
    r[k] = receivers.of(rep.receiver);
    p[k] = paths.of(path);
    w[k] = windows.of(`${path}@${rep.window}`);
    y[k] = rep.snr;
  });
  // How many windows each receiver reported in, and so how much each of its reports
  // weighs. No receiver is asked for more history than the data holds.
  const seen = Array.from({ length: receivers.size }, () => new Set<number>());
  reports.forEach((rep, k) => seen[r[k]!]!.add(rep.window));
  const need = Math.min(witnessWindows, new Set(reports.map((rep) => rep.window)).size);
  const weight = new Float64Array(n);
  for (let k = 0; k < n; k++) weight[k] = Math.min(1, seen[r[k]!]!.size / need);
  const mean = n > 0 ? median(Array.from(y)) : 0;
  // The path term has two parts: the path's usual loss, and how this window differs
  // from it. A window with no reports of its own then falls back to the usual loss.
  const T = new Float64Array(senders.size), N = new Float64Array(receivers.size);
  const L = new Float64Array(paths.size), dL = new Float64Array(windows.size);
  const error = (k: number) => {
    const e = y[k]! - (mean + T[s[k]!]! - N[r[k]!]! - L[p[k]!]! - dL[w[k]!]!);
    return e > clip ? clip : e < -clip ? -clip : e;
  };
  // One term at a time: move each value by the weighted average error of its own
  // reports, counted as if it also had `shrink` reports saying zero.
  const update = (term: Float64Array, of: Uint32Array, sign: 1 | -1) => {
    const sum = new Float64Array(term.length), count = new Float64Array(term.length);
    for (let k = 0; k < n; k++) {
      sum[of[k]!]! += sign * weight[k]! * error(k);
      count[of[k]!]! += weight[k]!;
    }
    for (let i = 0; i < term.length; i++) term[i] = (term[i]! * count[i]! + sum[i]!) / (count[i]! + shrink);
  };
  for (let pass = 0; pass < passes; pass++) {
    update(T, s, 1);
    update(N, r, -1);
    update(L, p, -1);
    update(dL, w, -1);
  }
  const at = (term: Float64Array, id: number | undefined) => (id === undefined ? undefined : term[id]!);
  const loss: Model["loss"] = (q) => {
    const path = pathKey(q.senderCell, q.receiverCell, directed);
    const usual = at(L, paths.find(path));
    return usual === undefined ? undefined : usual + (at(dL, windows.find(`${path}@${q.window}`)) ?? 0);
  };
  const strength = (call: string) => at(T, senders.find(call));
  const noise = (call: string) => at(N, receivers.find(call));
  return {
    mean, strength, noise, loss,
    predict: (q) => mean + (strength(q.sender) ?? 0) - (noise(q.receiver) ?? 0) - (loss(q) ?? 0),
  };
}

/**
 * The simple alternative the fit has to beat: the median SNR reported from one cell to
 * another in that window; failing that, for that pair of cells at any time; failing
 * that, the median of everything.
 */
export function cellMedian(reports: Report[]): (r: Omit<Report, "snr">) => number {
  const groups = new Map<string, number[]>();
  const add = (key: string, snr: number) => {
    const g = groups.get(key);
    if (g) g.push(snr);
    else groups.set(key, [snr]);
  };
  for (const r of reports) {
    const pair = `${r.senderCell}>${r.receiverCell}`;
    add(`${pair}@${r.window}`, r.snr);
    add(pair, r.snr);
    add("", r.snr);
  }
  const medians = new Map([...groups].map(([k, v]) => [k, median(v)]));
  return (r) => {
    const pair = `${r.senderCell}>${r.receiverCell}`;
    return medians.get(`${pair}@${r.window}`) ?? medians.get(pair) ?? medians.get("") ?? 0;
  };
}
