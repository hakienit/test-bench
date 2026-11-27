// The worker thread of lighthouseMetrics (TB-077): parses the run's manifest text and reads its reports, then posts only
// the RunMetrics back. A throw ends the worker, which the caller reads as "no metrics".
import { parentPort, workerData } from "node:worker_threads";
import { readLighthouseMetrics } from "./lighthouse.ts";

const { manifest, cwd, root } = workerData as { manifest: string; cwd: string; root: string };
parentPort!.postMessage(await readLighthouseMetrics(JSON.parse(manifest), { cwd, root }));
