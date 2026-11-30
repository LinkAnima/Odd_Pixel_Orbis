import { runJob, transferables, type Job, type JobResult } from "./jobs";

self.onmessage = (e: MessageEvent<Job>) => {
  const job = e.data;
  let res: JobResult;
  try {
    res = runJob(job, (k) => (self as unknown as Worker).postMessage({ kind: "progress", id: job.id, k }));
  } catch (err) {
    res = { kind: "error", id: job.id, message: String((err as Error)?.message ?? err) };
  }
  // unique buffers only (several views can share one)
  (self as unknown as Worker).postMessage(res, [...new Set(transferables(res))]);
};
