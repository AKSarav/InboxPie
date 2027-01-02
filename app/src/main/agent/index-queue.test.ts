import { describe, it, expect } from "vitest";

import { IndexQueue } from "./index-queue";

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

describe("IndexQueue", () => {
  it("runs jobs one at a time, in order, whichever account they belong to", async () => {
    const q = new IndexQueue();
    const log: string[] = [];
    const g = gate();
    const a = q.enqueue("A", async () => { log.push("A start"); await g.p; log.push("A end"); });
    const b = q.enqueue("B", async () => { log.push("B start"); });
    await Promise.resolve();
    expect(log).toEqual(["A start"]);          // B waits for A
    g.open();
    await Promise.all([a, b]);
    expect(log).toEqual(["A start", "A end", "B start"]);
  });

  it("reports busy per account, for a running and for a queued job", async () => {
    const q = new IndexQueue();
    const g = gate();
    const a = q.enqueue("A", () => g.p);
    const b = q.enqueue("B", async () => {});
    await Promise.resolve();
    expect(q.isBusy("A")).toBe(true);           // running
    expect(q.isBusy("B")).toBe(true);           // queued
    expect(q.isBusy("C")).toBe(false);
    g.open();
    await Promise.all([a, b]);
    expect(q.isBusy("A")).toBe(false);
    expect(q.isBusy("B")).toBe(false);
  });

  it("cancelling one account stops its running job and drops its queued ones — not another account's", async () => {
    const q = new IndexQueue();
    const g = gate();
    const ran: string[] = [];
    let sawCancel = false;
    const a = q.enqueue("A", async () => { await g.p; sawCancel = q.cancelRequested; });
    const a2 = q.enqueue("A", async () => { ran.push("A2"); });
    const b = q.enqueue("B", async () => { ran.push("B"); });
    await Promise.resolve();

    q.cancel("A");
    g.open();
    await Promise.all([a, a2, b]);

    expect(sawCancel).toBe(true);               // A's running job was told to stop
    expect(ran).toEqual(["B"]);                 // A's queued job never ran; B's did
    expect(q.cancelRequested).toBe(false);      // and B started clean — A's cancel was spent
  });

  it("cancelling someone else's account leaves the running job alone", async () => {
    const q = new IndexQueue();
    const g = gate();
    let sawCancel = false;
    const a = q.enqueue("A", async () => { await g.p; sawCancel = q.cancelRequested; });
    await Promise.resolve();
    q.cancel("B");
    g.open();
    await a;
    expect(sawCancel).toBe(false);
  });

  it("cancel() with no account stops everything (quit / reload)", async () => {
    const q = new IndexQueue();
    const g = gate();
    const ran: string[] = [];
    let sawCancel = false;
    const a = q.enqueue("A", async () => { await g.p; sawCancel = q.cancelRequested; });
    const b = q.enqueue("B", async () => { ran.push("B"); });
    await Promise.resolve();
    q.cancel();
    g.open();
    await Promise.all([a, b]);
    expect(sawCancel).toBe(true);
    expect(ran).toEqual([]);
  });

  it("a job cancelled while it waits calls onDropped instead of running", async () => {
    const q = new IndexQueue();
    const g = gate();
    const log: string[] = [];
    const a = q.enqueue("A", () => g.p);
    const b = q.enqueue("B", async () => { log.push("B ran"); }, () => log.push("B dropped"));
    const c = q.enqueue("C", async () => { log.push("C ran"); }, () => log.push("C dropped"));
    await Promise.resolve();
    q.cancel("B");
    g.open();
    await Promise.all([a, b, c]);
    expect(log).toEqual(["B dropped", "C ran"]);
  });

  it("a failing job does not stop the next one", async () => {
    const q = new IndexQueue();
    const ran: string[] = [];
    const a = q.enqueue("A", async () => { throw new Error("boom"); });
    const b = q.enqueue("A", async () => { ran.push("next"); });
    await Promise.all([a, b]);
    expect(ran).toEqual(["next"]);
  });
});
