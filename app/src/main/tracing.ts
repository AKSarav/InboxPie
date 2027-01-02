/**
 * OpenTelemetry traces for dev builds: one trace per AgentChat question, down to every agent step, DB method, SQL
 * statement, tool and LLM call (prompt and response included). Sent over OTLP/HTTP to whatever collector you run
 * yourself — SigNoz, Jaeger, Grafana Tempo — and to Langfuse when that is configured (langfuse-telemetry.ts).
 *
 * Off unless the build is unpackaged AND OTEL_EXPORTER_OTLP_ENDPOINT is set, e.g.
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run dev
 * Spans carry mail snippets, so like Langfuse it never points anywhere you didn't name.
 */

import { app } from "electron";
import { trace, SpanStatusCode, type Attributes, type Span } from "@opentelemetry/api";

const DEV = !!app && !app.isPackaged;   // `app` is missing under test mocks of electron
export const OTEL_ENABLED = DEV && !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const LANGFUSE_ON =
  DEV && !!process.env.LANGFUSE_PUBLIC_KEY && !!process.env.LANGFUSE_SECRET_KEY && !!process.env.LANGFUSE_BASE_URL;

const tracer = trace.getTracer("inboxpie");
const ARG_CHARS = 500;

/** Runs fn inside a span (sync or async). With no tracing set up the span is a no-op. */
export function span<T>(name: string, fn: (s: Span) => T, attributes?: Attributes): T {
  return tracer.startActiveSpan(name, { attributes }, (s) => {
    const fail = (e: unknown): never => {
      s.recordException(e as Error);
      s.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error)?.message });
      s.end();
      throw e;
    };
    try {
      const out = fn(s);
      if (out instanceof Promise) return out.then((v) => { s.end(); return v; }, fail) as T;
      s.end();
      return out;
    } catch (e) {
      return fail(e);
    }
  });
}

const brief = (v: unknown) => {
  try { return (JSON.stringify(v, (_k, x) => (x instanceof Set || x instanceof Map ? [...x] : x)) ?? "").slice(0, ARG_CHARS); }
  catch { return String(v).slice(0, ARG_CHARS); }
};

/** Every method of the class becomes a span — but only inside a trace, so scans and indexing stay unrecorded. */
function traceMethods(proto: object, prefix: string): void {
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (name === "constructor" || typeof d?.value !== "function") continue;
    const orig = d.value as (...a: unknown[]) => unknown;
    Object.defineProperty(proto, name, {
      ...d,
      value: function (this: unknown, ...args: unknown[]) {
        if (!trace.getActiveSpan()) return orig.apply(this, args);
        return span(`${prefix}.${name}`, () => orig.apply(this, args), { "code.args": brief(args) });
      },
    });
  }
}

/** Every SQLite statement run inside a trace becomes a span with its SQL and row count. */
function traceSqlite(proto: Record<string, unknown>): void {
  for (const m of ["all", "get", "run", "iterate"]) {
    const orig = proto[m] as (...a: unknown[]) => unknown;
    proto[m] = function (this: { sourceSQL?: string }, ...args: unknown[]) {
      if (!trace.getActiveSpan()) return orig.apply(this, args);
      return span(`sql.${m}`, (s) => {
        const out = orig.apply(this, args);
        if (Array.isArray(out)) s.setAttribute("db.rows", out.length);
        return out;
      }, { "db.system": "sqlite", "db.statement": this.sourceSQL ?? "", "db.params": brief(args) });
    };
  }
}

let provider: import("@opentelemetry/sdk-trace-node").NodeTracerProvider | null = null;
let initPromise: Promise<void> | null = null;

async function init(): Promise<void> {
  const { NodeTracerProvider, BatchSpanProcessor } = await import("@opentelemetry/sdk-trace-node");
  const { resourceFromAttributes } = await import("@opentelemetry/resources");
  const spanProcessors = [];
  if (OTEL_ENABLED) {
    const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");
    spanProcessors.push(new BatchSpanProcessor(new OTLPTraceExporter()));   // reads OTEL_EXPORTER_OTLP_ENDPOINT itself
    traceSqlite((await import("node:sqlite")).StatementSync.prototype as unknown as Record<string, unknown>);
    traceMethods((await import("./db/inboxpie-db")).InboxPieDB.prototype, "db");
    console.log(`[OTel] tracing enabled → ${process.env.OTEL_EXPORTER_OTLP_ENDPOINT}`);
  }
  if (LANGFUSE_ON) {
    const { LangfuseSpanProcessor } = await import("@langfuse/otel");
    spanProcessors.push(new LangfuseSpanProcessor());
    console.log(`[Langfuse] tracing enabled → ${process.env.LANGFUSE_BASE_URL}`);
  }
  provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": process.env.OTEL_SERVICE_NAME ?? "inboxpie-app" }),
    spanProcessors,
  });
  provider.register();
}

/** Registers the tracer provider once; a no-op when neither OTLP nor Langfuse is configured. */
export function initTracing(): Promise<void> {
  if (!OTEL_ENABLED && !LANGFUSE_ON) return Promise.resolve();
  return (initPromise ??= init().catch((e) => console.warn("[OTel] tracing setup failed:", e)));
}

/** Sends buffered spans now, so a finished question shows up without waiting for the next batch. */
export async function flushTracing(): Promise<void> {
  try { await provider?.forceFlush(); } catch (e) { console.warn("[OTel] flush failed:", e); }
}
