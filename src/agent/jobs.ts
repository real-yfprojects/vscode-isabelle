/*
 * Tool calls that go on after the call has returned: a call that takes longer than its agent
 * wants to wait hands over to a job, which the agent collects with the id it was given.
 *
 * Nothing here knows VS Code or the prover, so that the suite for the transport can test it
 * without either. The work is a function that settles to the answer; whoever waits for the
 * job decides whether cancelling its own call also cancels the job (it does until the job
 * has been handed over, not after).
 */
import type { CancellationToken } from 'vscode'
import { Cancellation } from './mcp_http'
import type { Progress, ToolResult } from './tools'

export interface Job<D> {
  /** Given when the job is handed over (`Jobs.add`); empty before. */
  id: string
  /** What the job does, for the answer that says it still runs. The work may refine it. */
  label: string
  readonly started: number
  /** Whatever the work wants to know about itself, such as the theory it runs on. */
  readonly data: D
  /** Where its progress goes: the call that waits for it just now, if any. */
  progress: Progress | undefined
  /** The answer, once the job has ended. */
  result: ToolResult | undefined
  /** Settles once, with the answer; with a cancelled one when the job is cancelled. */
  done: Promise<ToolResult>
  /** Cancels the work (its token) and settles `done` at once: a request to the prover may not
      stop at the cancellation, and nobody should wait for it. */
  cancel(): void
}

const CANCELLED: ToolResult = { text: 'Cancelled.', isError: true }

/** Starts the work, which gets its token, a progress that goes wherever the job's call is
    now, and the job. Never rejects: a work that throws is an answer with `isError`. */
export function startJob<D>(
  data: D,
  work: (token: CancellationToken, progress: Progress, job: Job<D>) => Promise<ToolResult>,
): Job<D> {
  const cancellation = new Cancellation()
  let stop!: (r: ToolResult) => void
  const cancelled = new Promise<ToolResult>(resolve => { stop = resolve })
  const job: Job<D> = {
    id: '', label: '', started: Date.now(), data, progress: undefined, result: undefined,
    done: undefined as unknown as Promise<ToolResult>,
    cancel: () => { cancellation.cancel(); stop(CANCELLED) },
  }
  const report: Progress = (message, percentage) => job.progress?.(message, percentage)
  const running = Promise.resolve()
    .then(() => work(cancellation.token, report, job))
    .catch((err): ToolResult => ({ text: err instanceof Error ? err.message : String(err), isError: true }))
  job.done = Promise.race([running, cancelled]).then(r => {
    job.result ??= r
    return job.result
  })
  return job
}

/** The answer of the job if it comes within `ms`, else undefined: the job goes on. A call
    that is cancelled meanwhile stops waiting, and the job is left to its caller. */
export async function waitFor<D>(job: Job<D>, ms: number, token?: CancellationToken)
    : Promise<ToolResult | undefined> {
  if (job.result) return job.result
  let timer: ReturnType<typeof setTimeout> | undefined
  let off: { dispose(): unknown } | undefined
  const stop = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), ms)
    off = token?.onCancellationRequested(() => resolve(undefined))
  })
  try { return await Promise.race([job.done, stop]) }
  finally {
    clearTimeout(timer)
    off?.dispose()
  }
}

/** The jobs that were handed over, by id, for the calls that collect them: the newest
    `keep`, those that have ended going first. */
export class Jobs<D> {
  private readonly jobs = new Map<string, Job<D>>()
  private count = 0

  constructor(private readonly keep = 16) {}

  add(job: Job<D>): string {
    job.id = `j${++this.count}`
    this.jobs.set(job.id, job)
    while (this.jobs.size > this.keep) {
      const gone = [...this.jobs.values()].find(j => j.result) ?? this.jobs.values().next().value
      this.jobs.delete((gone as Job<D>).id)
    }
    return job.id
  }

  /** By id as the agent writes it: any case, with blanks around. */
  get(id: string): Job<D> | undefined {
    return this.jobs.get(id.trim().toLowerCase())
  }
}
