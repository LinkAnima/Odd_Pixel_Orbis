// Runs jobs in a background worker; falls back to the main thread if workers are blocked.

import GenWorker from "./gen.worker?worker&inline";
import { runJobAsync, type Job, type JobResult } from "./jobs";

type Pending = { job: Job; resolve: (r: JobResult) => void; reject: (e: Error) => void; progress?: (k: number) => void };

export class Runner {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;

  /** True while jobs run in the background worker (false after a fallback to the main thread). */
  get usingWorker(): boolean { return this.worker !== null; }

  constructor() {
    try {
      this.worker = new GenWorker();
      this.worker.onmessage = (e: MessageEvent<JobResult>) => this.receive(e.data);
      this.worker.onerror = () => this.failWorker();
    } catch {
      this.worker = null;
    }
  }

  private receive(r: JobResult) {
    const p = this.pending.get(r.id);
    if (!p) return;
    if (r.kind === "progress") { p.progress?.(r.k); return; }
    this.pending.delete(r.id);
    if (r.kind === "error") p.reject(new Error(r.message));
    else p.resolve(r);
  }

  private failWorker() {
    // worker could not start (e.g. a strict content policy): finish everything on this thread
    this.worker?.terminate();
    this.worker = null;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) {
      runJobAsync(p.job, p.progress).then((r) => (r.kind === "error" ? p.reject(new Error(r.message)) : p.resolve(r)), (e) => p.reject(e as Error));
    }
  }

  generate(job: Omit<Extract<Job, { kind: "generate" }>, "id" | "kind">, progress?: (k: number) => void) {
    return this.run({ ...job, kind: "generate" }, progress) as Promise<Extract<JobResult, { kind: "generate" }>>;
  }
  mesh(job: Omit<Extract<Job, { kind: "mesh" }>, "id" | "kind">) {
    return this.run({ ...job, kind: "mesh" }) as Promise<Extract<JobResult, { kind: "mesh" }>>;
  }
  export(job: Omit<Extract<Job, { kind: "export" }>, "id" | "kind">, progress?: (k: number) => void) {
    return this.run({ ...job, kind: "export" }, progress) as Promise<Extract<JobResult, { kind: "export" }>>;
  }
  textures(job: Omit<Extract<Job, { kind: "textures" }>, "id" | "kind">, progress?: (k: number) => void) {
    return this.run({ ...job, kind: "textures" }, progress) as Promise<Extract<JobResult, { kind: "export" }>>;
  }

  private run(job: { kind: Job["kind"] }, progress?: (k: number) => void): Promise<JobResult> {
    const id = this.nextId++;
    const full = { ...job, id } as unknown as Job;
    return new Promise((resolve, reject) => {
      if (this.worker) {
        this.pending.set(id, { job: full, resolve: resolve as (r: JobResult) => void, reject, progress });
        this.worker.postMessage(full);
        return;
      }
      setTimeout(() => {
        runJobAsync(full, progress).then((r) => (r.kind === "error" ? reject(new Error(r.message)) : resolve(r)), reject);
      }, 0);
    });
  }
}
