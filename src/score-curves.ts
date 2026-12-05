// The live score's curves, as tools/live-fit.mjs printed them on 2026-12-04 from one
// day's capture: FT8, windows of 25 minutes, fitted on the earlier half of the day over
// all the bands below and judged on the later half. Generated; refit rather than edit.
import type { Curves } from "./live-score";

export const CURVES: Curves = {
  own: {
    weights: [0.7171, 0.6918, 0.1758, 0.5365],
    table: [0.0087, 0.0391, 0.0992, 0.1635, 0.2234, 0.2791, 0.3401, 0.3739, 0.3739, 0.3911, 0.3957, 0.4185, 0.4753, 0.5212, 0.6041, 0.6823, 0.7245, 0.7245, 0.7245, 0.7245, 0.7245],
  },
  area: {
    weights: [0.1477, 0.8629, 0.2503],
    table: [0.0098, 0.0407, 0.1004, 0.1644, 0.2128, 0.2816, 0.2993, 0.3365, 0.381, 0.3837, 0.4086, 0.4597, 0.4843, 0.5583, 0.6933, 0.6933, 0.6933, 0.6933, 0.6933, 0.6933, 0.6933],
  },
};

/**
 * Where a score is offered. On 60 m and 6 m the curves were under 10% better than the
 * plain rate, against 12 to 19% on these. Only FT8 has been measured.
 */
export const SCORED_BANDS = new Set(["160m", "80m", "40m", "30m", "20m", "17m", "15m", "12m", "10m"]);
export const SCORED_MODES = new Set(["FT8"]);
