// Score version 1's spot inputs (inputs 5 to 11 of the frozen test, validation SPEC.md, and
// the dx's place they need), as pure rules over the spots the store picked out. The store
// (src/band-store.ts) finds the spots; replaying the capture goes through the same store and
// these same rules, so what is measured offline is what the server computes.

/** The bands the study read; a request on any other has all these inputs missing. */
export const INPUT_BANDS: ReadonlySet<string> = new Set(["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m", "2m"]);
/** Only these modes' spots count, on any of the bands above. The request's own mode is not matched. */
export const INPUT_MODES: ReadonlySet<string> = new Set(["FT8", "FT4"]);
/** Seconds of spots most inputs read: a spot counts if its row's second is in (Ti - 1800, Ti]. */
export const WINDOW_S = 1800;
/** The dx's median dB reads (Ti - 900, Ti]. */
export const DX_SNR_S = 900;
/** The dx's place is its latest locator in (Ti - 7200, Ti]. */
export const PLACE_S = 7200;
const NEAR_KM = 1500;

export interface SpotInputs {
  ops_snr_med: number | null;
  ops_near1500_snr: number | null;
  ops_near1500_n: number | null;
  dx_heard_me30: number | null;
  dx_heard_me_snr: number | null;
  dxs_snr_med: number | null;
  dxs_n30: number | null;
}

/** Every input missing: a band outside INPUT_BANDS. */
export const MISSING: SpotInputs = {
  ops_snr_med: null, ops_near1500_snr: null, ops_near1500_n: null, dx_heard_me30: null, dx_heard_me_snr: null, dxs_snr_med: null, dxs_n30: null,
};

const LOCATOR = /^[A-R]{2}[0-9]{2}/i;

/** A 4-character square as one number (field, then square), or null when the text is no locator. */
export function squareId(grid: string): number | null {
  if (!LOCATOR.test(grid)) return null;
  const g = grid.toUpperCase();
  return ((g.charCodeAt(0) - 65) * 18 + (g.charCodeAt(1) - 65)) * 100 + Number(g.slice(2, 4));
}

/** The centre of a square, in degrees. */
function centre(id: number): { lat: number; lon: number } {
  const field = Math.floor(id / 100), sq = id % 100;
  return { lat: (field % 18) * 10 - 90 + (sq % 10) + 0.5, lon: Math.floor(field / 18) * 20 - 180 + Math.floor(sq / 10) * 2 + 1 };
}

/** Great-circle distance between two squares' centres, on a sphere of 6,371 km, worked as the study's `dist`. */
export function km(a: number, b: number): number {
  const p = centre(a), q = centre(b);
  const r = Math.PI / 180;
  const p1 = p.lat * r, p2 = q.lat * r, dl = (q.lon - p.lon) * r;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

/** The middle value, or the mean of the middle two. */
export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A station's latest locator in one role: its row's second and square. */
export type Seen = { s: number; square: number };

/**
 * The dx's place: its latest locator as sender or receiver, if it is in (Ti - 7200, Ti]. Each
 * role holds its latest spot; within one second, the larger square number wins.
 */
export function place(asSender: Seen | undefined, asReceiver: Seen | undefined, Ti: number): number | null {
  const ok = (x: Seen | undefined) => (x && x.s > Ti - PLACE_S ? x : undefined);
  const a = ok(asSender), b = ok(asReceiver);
  if (!a || !b) return (a ?? b)?.square ?? null;
  return a.s !== b.s ? (a.s > b.s ? a : b).square : Math.max(a.square, b.square);
}

/** The operator's spots as sender on the band, in the 30-minute window. */
export interface OperatorSpots {
  snr: number[];
  /** Each receiver as written (a name number), and its square or null. */
  receiver: number[];
  square: (number | null)[];
}

/** What the store found for one dx on the band. */
export interface DxSpots {
  place: number | null;
  /** Its reports of the operator, as receiver, in 30 minutes. */
  heardMe: number[];
  /** dB of the spots it sent in the last 900 s. */
  sentSnr15: number[];
  /** Distinct receivers (as written) of the spots it sent in 30 minutes. */
  receivers30: number;
}

export function spotInputs(op: OperatorSpots, dx: DxSpots): SpotInputs {
  let nearSnr: number | null = null, nearN: number | null = null;
  if (dx.place !== null) {
    const near = new Set<number>();
    op.square.forEach((sq, i) => {
      if (sq === null || km(dx.place!, sq) >= NEAR_KM) return;
      near.add(op.receiver[i]!);
      nearSnr = nearSnr === null ? op.snr[i]! : Math.max(nearSnr, op.snr[i]!);
    });
    nearN = Math.log1p(near.size);
  }
  return {
    ops_snr_med: op.snr.length ? median(op.snr) : null,
    ops_near1500_snr: nearSnr,
    ops_near1500_n: nearN,
    dx_heard_me30: dx.heardMe.length ? 1 : 0,
    dx_heard_me_snr: dx.heardMe.length ? Math.max(...dx.heardMe) : null,
    dxs_snr_med: dx.sentSnr15.length ? median(dx.sentSnr15) : null,
    dxs_n30: Math.log1p(dx.receivers30),
  };
}
