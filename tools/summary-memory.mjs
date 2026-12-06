// What one band summary costs in memory: built from synthetic reports shaped like 40m FT8
// on 2026-12-06 08:24Z (193,073 reports, 1,248 senders, 1,877 receivers), times a station
// multiplier for a busier band. Prints the heap allocated while building (young
// generation made large enough that nothing is collected mid-build, so this is the peak)
// and the heap still held by the summary after a full collection. Typed arrays' buffers
// count with the heap.
//
//   node --expose-gc --max-semi-space-size=256 tools/summary-memory.mjs [multiplier]
import { summarise } from "../src/live-score.ts";

const mult = Number(process.argv[2] ?? 1);
const [N, S, R] = [193_073, 1_248 * mult, 1_877 * mult];
let seed = 1;
const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const L = "ABCDEFGHIJKLMNOPQR";
const cellOf = (n) => L[n % 18] + L[(n >> 5) % 18] + ((n >> 3) % 2) + ((n >> 7) % 2);
// The store hands out the same string for a name every time; so does this.
const senders = Array.from({ length: S }, (_, i) => [`S${i}`, cellOf(i * 7 + 1)]);
const receivers = Array.from({ length: R }, (_, i) => [`R${i}`, cellOf(i * 13 + 3)]);
const picks = Array.from({ length: N }, () => [Math.floor(rand() ** 2 * S), Math.floor(rand() ** 2 * R)]);
function* rows() {
  for (const [a, b] of picks) yield { sender: senders[a][0], receiver: receivers[b][0], senderCell: senders[a][1], receiverCell: receivers[b][1] };
}

const MB = (n) => `${(n / 1e6).toFixed(1)} MB`;
// The JS heap and typed arrays' buffers, which live outside it but count the same.
const used = () => {
  for (let i = 0; i < 4; i++) globalThis.gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};
const before = used();
const summary = summarise(rows(), false);
const m = process.memoryUsage(), built = m.heapUsed + m.arrayBuffers;
const held = used();
console.log(`x${mult}: ${N} reports, ${summary.senders.size} senders; allocated while building ${MB(built - before)}, held after GC ${MB(held - before)}`);
