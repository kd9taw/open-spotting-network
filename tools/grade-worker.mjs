// A worker thread of tools/grade-version.mjs: is sent operators one at a time, and answers
// each with the reading without that operator's calls.
import { parentPort, workerData } from "node:worker_threads";
import { leaveOut } from "./grade-version.mjs";

const reading = leaveOut(workerData);
parentPort.on("message", (op) => parentPort.postMessage(reading(op)));
