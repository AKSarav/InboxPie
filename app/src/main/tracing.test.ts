import { describe, it, expect, vi, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("electron", () => ({ app: { isPackaged: false } }));
vi.mock("./db/inboxpie-db", () => ({
  InboxPieDB: class { searchMailsMeta(terms: string[]) { return terms.length; } },
}));

// A stand-in collector: records every OTLP/HTTP export body.
const bodies: string[] = [];
const server = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => { bodies.push(b); res.writeHead(200, { "content-type": "application/json" }).end("{}"); });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => { server.close(); });

describe("dev tracing", () => {
  it("exports a root span with DB-method and SQL child spans, and records nothing outside a trace", async () => {
    const { initTracing, flushTracing, span } = await import("./tracing");
    const { DatabaseSync } = await import("node:sqlite");
    const { InboxPieDB } = await import("./db/inboxpie-db");
    await initTracing();

    const db = new DatabaseSync(":memory:");
    db.prepare("SELECT 'outside' AS x").all();   // no active trace → no span
    const rows = span("chatQuery", () => {
      new (InboxPieDB as any)().searchMailsMeta(["northgate"]);
      return db.prepare("SELECT 1 AS one").all();
    });
    expect(rows).toEqual([{ one: 1 }]);
    await flushTracing();

    const sent = bodies.join("\n");
    expect(sent).toContain("chatQuery");
    expect(sent).toContain("db.searchMailsMeta");
    expect(sent).toContain("sql.all");
    expect(sent).toContain("SELECT 1 AS one");
    expect(sent).not.toContain("outside");
  });
});
