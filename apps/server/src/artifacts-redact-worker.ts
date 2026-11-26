// The worker thread of evidenceRedaction (TB-069): redacts one run's files in place, one message at a time, with the
// run's secret values from workerData and the budget the server keeps.
import { parentPort, workerData } from "node:worker_threads";
import { evidenceRedactors, redactFile } from "./artifacts-redact.ts";

const r = evidenceRedactors((workerData as { values: string[] }).values);
parentPort!.on("message", async ({ file, root, max, budget }: { file: string; root: string; max: number; budget: typeof r.budget }) => {
  r.budget = budget;
  const result = await redactFile(file, root, r, max);
  parentPort!.postMessage({ result, budget: r.budget });
});
