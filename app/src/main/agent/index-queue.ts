/**
 * The index job queue.
 *
 * Jobs run one at a time — two embedding / LLM loops must never run concurrently — but every job belongs
 * to ONE account (its mailbox id). That is what makes status, pause and cancel per account: asking "is
 * this account indexing?" or "stop this account" never touches another account's work, and a job indexes
 * the account it was queued for however many accounts the user switches through before it runs.
 */

interface IndexJob { accountId: string; cancelled: boolean }

export class IndexQueue {
  private chain: Promise<unknown> = Promise.resolve();
  private running: IndexJob | null = null;
  private readonly queued = new Set<IndexJob>();

  /** Set when the RUNNING job should stop (checked by the job between batches); reset as each job starts. */
  cancelRequested = false;

  /** Is a job queued or running for this account? */
  isBusy(accountId: string): boolean {
    return this.running?.accountId === accountId ||
      [...this.queued].some((j) => j.accountId === accountId && !j.cancelled);
  }

  /** Stop this account's running job and drop its queued ones — or, with no account, everyone's. */
  cancel(accountId?: string): void {
    for (const j of this.queued) if (!accountId || j.accountId === accountId) j.cancelled = true;
    if (this.running && (!accountId || this.running.accountId === accountId)) this.cancelRequested = true;
  }

  /**
   * Queue a job for an account. The promise settles when the job has run (or been dropped); it never rejects.
   * `onDropped` runs instead of `fn` when the job was cancelled while it waited — the caller has usually
   * announced the job already (an index run row, a "started" event), and only `onDropped` can close those.
   */
  enqueue(accountId: string, fn: () => Promise<void>, onDropped?: () => void): Promise<void> {
    const job: IndexJob = { accountId, cancelled: false };
    this.queued.add(job);
    const done = this.chain.then(async () => {
      this.queued.delete(job);
      if (job.cancelled) {                // paused or cancelled while it waited its turn
        try { onDropped?.(); } catch (e) { console.error("[index] onDropped failed:", (e as Error)?.message ?? e); }
        return;
      }
      this.cancelRequested = false;       // each job starts clean — a cancel meant for the previous one is spent
      this.running = job;
      try {
        await fn();
      } finally {
        this.running = null;
      }
    }).catch((e) => {
      console.error("[index] job failed:", (e as Error)?.message ?? e);
    });
    this.chain = done;
    return done;
  }
}

export const indexQueue = new IndexQueue();
