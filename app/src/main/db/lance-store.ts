import type * as LanceTypes from "@lancedb/lancedb";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MODEL_NAME, EMBEDDING_DIM } from "../agent/embeddings";

const LANCE_DIR  = path.join(os.homedir(), ".inboxpie", "lancedb");

// Loaded on first use, not at startup: a native module that can't load must turn Deep search off, not stop the app
// from opening. LanceDB publishes no Intel-Mac (darwin-x64) build, so there it is never loaded at all.
export const LANCE_SUPPORTED = !(process.platform === "darwin" && process.arch === "x64");
let lancedb: typeof LanceTypes;
const TABLE_NAME = "emails";
/** Per-mail tag list, lower-cased. Pre-filtered with `array_has_any`, indexed with `Index.labelList()`. */
const TAGS_COLUMN = "tags";
/** Above this many distinct tag sets, a reconcile writes nothing and scopes stay on id lists. */
/**
 * `scope` is required by the TYPES, but a type is no protection against an `as any`, plain JS, or an
 * `undefined` that slipped through: without a scope a query would read every account's mail. Refuse it.
 */
function requireScope(scope: LanceScope | null | undefined): LanceScope {
  if (!scope?.mailboxId) throw new Error("Refusing to query the mail index without an account scope.");
  return scope;
}

const MAX_TAG_UPDATE_GROUPS = 64;

export interface LanceEmailRecord {
  id:           string;
  /** Tenant key — `mailboxes.id` in SQLite. Every read is filtered on it; see `LanceScope.mailboxId`. */
  mailbox_id:   string;
  vector:       number[];
  subject:      string;
  sender_email: string;
  sender_name:  string;
  domain:       string;
  folder:       string;
  folder_type:  string;
  date_unix:    number;
  year:         number;
  is_read:      number;   // 0 | 1
  size:         number;
  text_indexed: string;
  /**
   * The mail's tags, lower-cased (SQLite's `mail_tags.tag` is COLLATE NOCASE; DataFusion is byte-exact).
   * Always present — never omitted and never null. Appending a row that lacks a column the table has
   * fails the whole batch with "Append with different schema", which surfaces as a silent
   * "0 indexed, N errors" that reads like an embedding fault. `upsertBatch` defaults it as a backstop.
   */
  tags:         string[];
}

export interface SearchResult {
  id:           string;
  subject:      string;
  sender_email: string;
  sender_name:  string;
  domain:       string;
  folder:       string;
  folder_type:  string;
  date_unix:    number;
  year:         number;
  is_read:      number;
  size:         number;
  text_indexed: string;
  score:        number;  // cosine similarity 0..1
}

/**
 * Restrict a query to the Virtual Box mails the user exposed to the agent (e.g. the mails carrying a tag).
 *
 * A scope is always an explicit id set, and is ALWAYS re-checked on the returned rows (`withinScope`), so
 * a mistake in one query path can never leak out-of-scope mail to the agent. `lanceTags` is a faster way
 * of expressing the SAME set as a pre-filter — see `scopeClause`.
 */
export interface LanceScope {
  /** The account this scope belongs to. Always part of the pre-filter, so a scope can never reach another account's rows. */
  readonly mailboxId: string;
  /** The authoritative membership: SQLite is the source of truth for which mails carry a tag. */
  readonly ids: ReadonlySet<string>;
  /**
   * The tag names behind `ids`, lower-cased — set ONLY when the `tags` column is known to match SQLite
   * (see tag-sync.ts). When present the pre-filter becomes one indexed `array_has_any`, instead of an
   * `id IN (…)` literal that grows with the scope (a 50,000-mail tag is a ~600 KB SQL string).
   */
  readonly lanceTags?: readonly string[];
}

/** Lower-cased, de-duplicated, sorted — the canonical form stored in the column and used in filters. */
export function normalizeLanceTags(tags: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const t of tags) {
    const clean = String(t ?? "").trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

const sqlStr = (v: string) => `'${v.replace(/'/g, "''")}'`;

/** SQL predicate for an id set. An empty set matches nothing (`id IN ()` is invalid SQL). */
function idScopeClause(ids: ReadonlySet<string>): string {
  if (ids.size === 0) return "1 = 0";
  return `id IN (${[...ids].map(sqlStr).join(", ")})`;
}

/**
 * Pre-filter for a scope: the indexed tag column when it is trustworthy, the id list otherwise.
 *
 * Both express the same set, so this is purely an optimisation — and because `withinScope` still runs on
 * the rows, a column that is stale in the POSITIVE direction (says tagged when SQLite says not) cannot
 * leak. The negative direction (column missing a tag that SQLite has) would silently drop mail, which is
 * why `lanceTags` is only ever set once the column has been reconciled.
 */
function scopeClause(scope: LanceScope): string {
  const tags = scope.lanceTags;
  const members = tags && tags.length
    ? `array_has_any(tags, [${tags.map(sqlStr).join(", ")}])`
    : idScopeClause(scope.ids);
  return `${mailboxClause(scope.mailboxId)} AND ${members}`;
}

/** SQL predicate for the tenant column. */
function mailboxClause(mailboxId: string): string {
  return `mailbox_id = ${sqlStr(mailboxId)}`;
}

/** Either a full scope or just an account — both pin the query to one mailbox. */
type MailboxFilter = LanceScope | string;
const filterMailboxId = (f: MailboxFilter) => (typeof f === "string" ? f : f.mailboxId);
const filterClause = (f: MailboxFilter) => (typeof f === "string" ? mailboxClause(f) : scopeClause(f));
const filterScope = (f: MailboxFilter): LanceScope | null => (typeof f === "string" ? null : f);

/** How a scope was pre-filtered, for the search log — so a fallback to id lists is visible, not silent. */
function scopeDescription(scope: LanceScope): string {
  return scope.lanceTags?.length
    ? `tags [${scope.lanceTags.join(", ")}] (${scope.ids.size} mails, indexed pre-filter)`
    : `${scope.ids.size} ids`;
}

/** Defence in depth: drop anything outside the scope even if a query path forgot to filter. */
function withinScope<T extends { id: string }>(rows: T[], scope?: LanceScope | null): T[] {
  return scope ? rows.filter((r) => scope.ids.has(r.id)) : rows;
}


export interface SearchOptions {
  folder?:      string;
  folderType?:  string;
  domain?:      string;   // exact domain match, e.g. "northwindfunds.com"
  senderEmail?: string;   // exact sender email match
  limit?:       number;
  yearFrom?:    number;
  yearTo?:      number;
  queryText?:   string;   // raw query — enables hybrid (vector + BM25 full-text) + RRF rerank
  scope:        LanceScope;  // required: pins the query to one account and the user's tagged mails (see LanceScope)
}

export interface LanceStats {
  total:   number;
  folders: string[];
  domains: number;
  years:   number[];
}

class LanceStore {
  private db:    LanceTypes.Connection | null = null;
  private table: LanceTypes.Table      | null = null;

  /** Path to a small file that records which embedding model built this index. */
  private get _stampPath(): string {
    return path.join(LANCE_DIR, ".embedding-model");
  }

  /** Read the model stamp that was used to build the current LanceDB index. */
  private _readStamp(): string {
    try { return fs.readFileSync(this._stampPath, "utf8").trim(); } catch { return ""; }
  }

  /** Write the current model name so we can detect model changes on next startup. */
  private _writeStamp(): void {
    try { fs.writeFileSync(this._stampPath, MODEL_NAME, "utf8"); } catch { /* ignore */ }
  }

  async open(): Promise<void> {
    if (this.db) return;
    if (!LANCE_SUPPORTED) throw new Error("Deep search is not available on Intel Macs");
    lancedb ??= await import("@lancedb/lancedb");
    fs.mkdirSync(LANCE_DIR, { recursive: true });
    this.db = await lancedb.connect(LANCE_DIR);
    const names = await this.db.tableNames();

    if (names.includes(TABLE_NAME)) {
      // ── Dimension-mismatch guard ────────────────────────────────────────────
      // If the index was built with a different embedding model the vector column
      // dimension won't match the current EMBEDDING_DIM. Drop and recreate the
      // table so the next indexing run rebuilds it with the correct schema.
      //
      // Two-layer check:
      //   1. Stamp file: model name stored at index-creation time → fast path.
      //   2. Live dim sample: catches databases created before the stamp feature,
      //      or cases where the stamp file was lost (e.g. manual deletion).
      const stamp = this._readStamp();
      let needsDrop = false;

      if (stamp && stamp !== MODEL_NAME) {
        console.log(
          `[lanceStore] Embedding model changed (${stamp} → ${MODEL_NAME}). ` +
          `Dropping stale index — please re-index your folders.`,
        );
        needsDrop = true;
      } else if (!stamp) {
        // No stamp: sample one row and compare vector length against expected dim.
        try {
          const tbl = await this.db.openTable(TABLE_NAME);
          const sample = await (tbl as any).query().limit(1).toArray() as Record<string, unknown>[];
          if (sample.length > 0) {
            const vec = sample[0]?.["vector"] as number[] | undefined;
            const storedDim = Array.isArray(vec) ? vec.length : 0;
            if (storedDim > 0 && storedDim !== EMBEDDING_DIM) {
              console.log(
                `[lanceStore] Vector dim mismatch: stored=${storedDim}, expected=${EMBEDDING_DIM}. ` +
                `Dropping stale index — please re-index your folders.`,
              );
              needsDrop = true;
            } else {
              // Dim matches (or table is empty) — write stamp to baseline future checks.
              this._writeStamp();
            }
          } else {
            this._writeStamp();
          }
        } catch {
          // Can't open or sample — proceed normally; worst case is a search error later.
        }
      }

      // A table built before tenancy has no mailbox_id, so no query could be pinned to an account.
      // Nothing can be inferred for those rows — drop it and let the next index run rebuild it.
      if (!needsDrop) {
        try {
          const tbl = await this.db.openTable(TABLE_NAME);
          const cols = (await tbl.schema()).fields.map((f: { name: string }) => f.name);
          if (!cols.includes("mailbox_id")) {
            console.log("[lanceStore] Index predates per-account tenancy (no mailbox_id). Dropping — please re-index.");
            needsDrop = true;
          }
        } catch { /* unreadable — leave it to the normal error paths */ }
      }

      if (needsDrop) {
        await this.db.dropTable(TABLE_NAME);
        fs.rmSync(this._stampPath, { force: true });
        this.table = null;
        this._tagColumn = null;
        return;
      }
      this.table = await this.db.openTable(TABLE_NAME);
    }
  }

  // ── tags column ─────────────────────────────────────────────────────────────
  /** null = not checked yet this process. */
  private _tagColumn: boolean | null = null;

  /**
   * Create the `tags` column if the table doesn't have it yet — on demand, not as a startup migration.
   *
   * The same call serves a brand new table and one built before the column existed; adding it to an
   * existing table is in place, so no re-index and no rebuild. Callers reach it at the two moments it
   * matters: `upsertBatch` (rows carry `tags`, so the column must exist before they are written) and
   * `hasTagColumn` (anything that reads or filters on tags).
   *
   * `addColumns` only accepts a SQL expression here (passing an Arrow Field is rejected by the 0.30 JS
   * binding), and the expression has to be typed: plain `make_array()` yields `List<Null>`, which
   * `array_has_any` cannot filter and `labelList` cannot index. `arrow_cast(…, 'List(Utf8)')` pins it.
   * Existing rows land on `[]` and stay un-filterable-but-harmless until tag-sync reconciles them.
   *
   * There is no rebuild fallback on purpose: `renameTable` is unsupported in LanceDB OSS, so a rebuild
   * means drop-then-create, and a crash in that window destroys an index only a full re-index can restore.
   */
  private async _ensureTagColumn(): Promise<void> {
    if (!this.table) { this._tagColumn = null; return; }
    try {
      const fields = (await this.table.schema()).fields.map((f: { name: string }) => f.name);
      if (fields.includes(TAGS_COLUMN)) { this._tagColumn = true; return; }
      console.log(`[lanceStore] Adding the '${TAGS_COLUMN}' column to the existing index (no re-index needed)…`);
      await (this.table as any).addColumns([
        { name: TAGS_COLUMN, valueSql: "arrow_cast(make_array(), 'List(Utf8)')" },
      ]);
      await this._ensureTagIndex();
      this._tagColumn = true;
      console.log(`[lanceStore] '${TAGS_COLUMN}' column added — empty until the next tag sync fills it`);
    } catch (e) {
      // A missing column only costs the pre-filter: every scoped path falls back to `id IN (…)`.
      console.warn(`[lanceStore] Could not add the '${TAGS_COLUMN}' column:`, (e as Error).message);
      this._tagColumn = false;
    }
  }

  /** Bitmap index backing `array_has_any`. Non-fatal: the filter still works without it, just slower. */
  private async _ensureTagIndex(): Promise<void> {
    try {
      await (this.table as any).createIndex(TAGS_COLUMN, { config: lancedb.Index.labelList(), replace: true });
    } catch (e) {
      console.warn(`[lanceStore] Could not index '${TAGS_COLUMN}':`, (e as Error).message);
    }
  }

  /** True when the table has a usable `tags` column — creating it on first ask. False when no table yet. */
  async hasTagColumn(): Promise<boolean> {
    await this.open();
    if (this._tagColumn === null) await this._ensureTagColumn();
    return this._tagColumn === true;
  }

  /**
   * LanceDB's own table version: durable across restarts and bumped by every write.
   *
   * Used by tag-sync as half of its stamp, so a launch where nothing has changed can skip re-reading
   * the column entirely. 0 when there is no table — a value no real table ever has.
   */
  async tableVersion(): Promise<number> {
    await this.open();
    if (!this.table) return 0;
    try { return await (this.table as any).version() as number; }
    catch { return 0; }
  }

  private async ensureDb(): Promise<LanceTypes.Connection> {
    await this.open();
    return this.db!;
  }

  async upsertBatch(records: LanceEmailRecord[]): Promise<void> {
    if (!records.length) return;
    const db = await this.ensureDb();
    // Every row must carry `tags`: appending a row that omits a column the table has fails the WHOLE
    // batch ("Append with different schema"), and buildVectorIndex catches per chunk — so the symptom
    // would be a silent "0 indexed, N errors" that reads like an embedding fault.
    const rows = records.map((r) => ({ ...r, tags: normalizeLanceTags(r.tags ?? []) })) as unknown as Record<string, unknown>[];
    if (!this.table) {
      // Create the table WITHOUT `tags`, then add the column — the same call an index built before the
      // column takes. One code path for both, and it sidesteps the inference trap: a first batch whose
      // rows all carry `tags: []` would infer the column as List<Null>, which `array_has_any` cannot
      // filter and `Index.labelList()` cannot index. Declaring the whole schema by hand would work too,
      // but it means a second source of truth for 13 columns that inference has always got right.
      const seed = records.map(({ tags: _tags, ...rest }) => rest) as unknown as Record<string, unknown>[];
      this.table = await db.createTable(TABLE_NAME, seed);
      await this._ensureTagColumn();
      // The column starts empty, so carry over any tags this first batch brought with it.
      const tagged = new Map(records.map((r) => [r.id, normalizeLanceTags(r.tags ?? [])]));
      if ([...tagged.values()].some((t) => t.length)) await this.reconcileTags(tagged);
      // Stamp the model so we can detect future model upgrades.
      this._writeStamp();
    } else {
      // The column has to exist BEFORE this append, and nothing opens the store at startup to guarantee
      // it: an index built before the column would otherwise fail here with "Found field not in schema",
      // and because buildVectorIndex catches per chunk the user would see "0 indexed, N errors" and read
      // it as an embedding fault. Cheap after the first call — `_tagColumn` is cached per process.
      await this._ensureTagColumn();
      await this.table.add(rows);
    }
    this._hasBodyCache.clear(); // newly added rows may contain body content
    this._profileCache = null;
    this._ftsReady     = false; // new rows aren't in the FTS index until rebuilt
    this._indexVersion++;
  }

  // ── Hybrid search support: BM25 full-text index + RRF reranker ───────────────
  private _ftsReady = false;
  private _reranker: any = null;

  /** Ensure a full-text (BM25) index exists on text_indexed. Rebuilt after new rows. */
  async ensureFtsIndex(): Promise<void> {
    if (this._ftsReady || !this.table) return;
    // replace:true rebuilds so newly-added rows are covered by the index.
    await (this.table as any).createIndex("text_indexed", {
      config: lancedb.Index.fts(),
      replace: true,
    });
    this._ftsReady = true;
  }

  private async getReranker(): Promise<any> {
    if (!this._reranker) {
      this._reranker = await (lancedb as any).rerankers.RRFReranker.create();
    }
    return this._reranker;
  }

  async search(queryVec: number[], opts: SearchOptions): Promise<SearchResult[]> {
    requireScope(opts.scope);
    await this.open();
    if (!this.table) {
      console.warn("[lanceStore] search: table not open, returning empty");
      return [];
    }

    const limit = opts.limit ?? 25;
    const esc = (s: string) => s.replace(/'/g, "''");
    const filters: string[] = [];
    // Case-insensitive on folder/domain/sender — folder names vary in case across mail
    // sources ("Inbox" stored vs "INBOX" requested), which silently returned 0 results.
    if (opts.folder)      filters.push(`LOWER(folder) = LOWER('${esc(opts.folder)}')`);
    if (opts.folderType)  filters.push(`LOWER(folder_type) = LOWER('${esc(opts.folderType)}')`);
    if (opts.domain)      filters.push(`LOWER(domain) = LOWER('${esc(opts.domain)}')`);
    if (opts.senderEmail) filters.push(`LOWER(sender_email) = LOWER('${esc(opts.senderEmail)}')`);
    if (opts.yearFrom)    filters.push(`year >= ${opts.yearFrom}`);
    if (opts.yearTo)      filters.push(`year <= ${opts.yearTo}`);

    const whereParts = opts.scope ? [...filters, scopeClause(opts.scope)] : filters;

    console.log(
      `[lanceStore] search → limit=${limit} filters=[${filters.join(", ") || "none"}]${opts.scope ? ` scope=${scopeDescription(opts.scope)}` : ""}` +
      ` vecDim=${queryVec.length} vecSample=[${queryVec.slice(0, 4).map(v => v.toFixed(4)).join(", ")}…]`,
    );

    try {
      const useHybrid = !!(opts.queryText && opts.queryText.trim());
      let q = (this.table as any).query().nearestTo(queryVec).distanceType("cosine");

      // HYBRID: combine vector similarity with BM25 full-text over the body, fused by RRF.
      // Full-text searches the COMPLETE text_indexed (untruncated), so it catches terms the
      // vector misses (long bodies / keyword matches like "mutual fund", amounts, fund names).
      if (useHybrid) {
        try {
          await this.ensureFtsIndex();
          const reranker = await this.getReranker();
          q = q
            .fullTextSearch(opts.queryText!.trim())
            .rerank(reranker);
        } catch (e) {
          console.warn("[lanceStore] hybrid unavailable, vector-only:", (e as Error).message);
        }
      }
      if (whereParts.length) q = q.where(whereParts.join(" AND "));
      q = q.limit(limit);
      const rows: Record<string, unknown>[] = await q.toArray();

      console.log(`[lanceStore] search (${useHybrid ? "hybrid" : "vector"}) returned ${rows.length} row(s)`);
      if (rows.length > 0) {
        if (useHybrid) console.log(`[lanceStore] hybrid row columns: ${Object.keys(rows[0]!).join(", ")}`);
        const top3 = rows.slice(0, 3).map(r =>
          `"${String(r["subject"] ?? "").slice(0, 50)}" dist=${Number(r["_distance"] ?? -1).toFixed(4)} rel=${Number(r["_relevance_score"] ?? -1).toFixed(4)}`
        );
        console.log(`[lanceStore] top results:\n  ${top3.join("\n  ")}`);
      }

      // `score` is cosine similarity to the query (0..1). Hybrid rows only carry RRF's `_relevance_score`
      // (Σ 1/(60+rank), ≤ ~0.033 — a rank, not a similarity), so similarity is computed from the row's own
      // vector instead; both sides are normalised, so it is the dot product. Order stays RRF's.
      const scoreOf = (r: Record<string, unknown>): number => {
        if (useHybrid && r["vector"] != null) {
          let dot = 0, i = 0;
          for (const x of r["vector"] as Iterable<number>) dot += x * (queryVec[i++] ?? 0);
          return Math.max(0, Math.min(1, dot));
        }
        return Math.max(0, 1 - Number(r["_distance"] ?? 1));
      };

      return withinScope(rows.map((r) => ({
        id:           String(r["id"]           ?? ""),
        subject:      String(r["subject"]      ?? ""),
        sender_email: String(r["sender_email"] ?? ""),
        sender_name:  String(r["sender_name"]  ?? ""),
        domain:       String(r["domain"]       ?? ""),
        folder:       String(r["folder"]       ?? ""),
        folder_type:  String(r["folder_type"]  ?? ""),
        date_unix:    Number(r["date_unix"]    ?? 0),
        year:         Number(r["year"]         ?? 0),
        is_read:      Number(r["is_read"]      ?? 0),
        size:         Number(r["size"]         ?? 0),
        text_indexed: String(r["text_indexed"] ?? ""),
        score:        scoreOf(r),
      })), opts.scope);
    } catch (e) {
      console.error("[lanceStore] search error:", e);
      return [];
    }
  }

  /**
   * Exhaustive BM25 full-text match over the FULL table — no top-K limit like
   * search()'s vector/hybrid path. search() always chains through `.nearestTo()`
   * (ANN), which has an implicit top-K even for its fused BM25 leg; this method
   * deliberately skips `.nearestTo()` entirely, so LanceDB's BM25 index (already
   * built via ensureFtsIndex()) returns every matching row, not just the
   * ANN-ranked top-N. That's what fixes "only 150 of 215 KestTag emails
   * considered" — the ANN leg alone can silently exclude real matches before a
   * downstream reranker ever sees them. `score` is a neutral placeholder;
   * callers should merge this with search()'s candidates and let a reranker
   * assign real relevance. Falls back to a raw LIKE scan if the FTS index isn't
   * available for any reason, so this never hard-fails search.
   *
   * Uses fuzzy matching (edit-distance 2): brand/product names in real email
   * text often don't match the literal spelling a user or LLM types — e.g.
   * "KestTag" (typed) vs "KESTag" (Kestrel's actual stylization) differ by one
   * character and are DIFFERENT TOKENS to exact BM25, so a bare-string query
   * silently returns 0 rows even though the term is genuinely present.
   * Verified against production data: fuzziness=2 recovers all matches that
   * fuzziness=0/1 miss for this exact case.
   */
  async searchExhaustive(term: string, opts: { limit?: number; operator?: "AND" | "OR"; scope: LanceScope }): Promise<SearchResult[]> {
    requireScope(opts.scope);
    await this.open();
    if (!this.table || !term.trim()) return [];
    const limit = opts.limit ?? 50000; // high limit for aggregation queries; LanceDB still enforces reasonable bounds
    // OR (default): any token matches — right when this is merged into a broader pool
    // (over-inclusion is harmless, the worker still filters per-mail). AND: every token
    // must be present — required when the caller uses this as the SOLE source of truth
    // (restrict_to_keyword) and the term has multiple words, since MatchQuery's default
    // OR semantics means "Eastfield Toll Plaza" matches on "Toll" or "Plaza" alone — both
    // common across an entire domain — silently returning the same broad pool as no
    // restriction at all.
    const operator = opts.operator ?? "OR";
    const toResult = (r: Record<string, unknown>): SearchResult => ({
      id:           String(r["id"]           ?? ""),
      subject:      String(r["subject"]      ?? ""),
      sender_email: String(r["sender_email"] ?? ""),
      sender_name:  String(r["sender_name"]  ?? ""),
      domain:       String(r["domain"]       ?? ""),
      folder:       String(r["folder"]       ?? ""),
      folder_type:  String(r["folder_type"]  ?? ""),
      date_unix:    Number(r["date_unix"]    ?? 0),
      year:         Number(r["year"]         ?? 0),
      is_read:      Number(r["is_read"]      ?? 0),
      size:         Number(r["size"]         ?? 0),
      text_indexed: String(r["text_indexed"] ?? ""),
      score:        0.5,
    });

    try {
      await this.ensureFtsIndex();
      const fuzzyQuery = new lancedb.MatchQuery(term.trim(), "text_indexed", {
        fuzziness: 2,
        operator: operator === "AND" ? lancedb.Operator.And : lancedb.Operator.Or,
      });
      let fq = (this.table as any).query().fullTextSearch(fuzzyQuery);
      if (opts.scope) fq = fq.where(scopeClause(opts.scope));
      const rows = await fq.limit(limit).toArray() as Record<string, unknown>[];
      console.log(`[lanceStore] searchExhaustive("${term}", operator=${operator}) → ${rows.length} row(s) (BM25 fuzzy)`);
      return withinScope(rows.map(toResult), opts.scope);
    } catch (e) {
      console.warn(`[lanceStore] searchExhaustive BM25 path failed, falling back to LIKE scan:`, (e as Error).message);
      try {
        const esc = (s: string) => s.replace(/'/g, "''");
        const like = `LOWER(text_indexed) LIKE LOWER('%${esc(term.trim())}%')`;
        const rows = await (this.table as any).query()
          .where(opts.scope ? `${like} AND ${scopeClause(opts.scope)}` : like)
          .limit(limit)
          .toArray() as Record<string, unknown>[];
        console.log(`[lanceStore] searchExhaustive("${term}") → ${rows.length} row(s) (LIKE fallback)`);
        return withinScope(rows.map(toResult), opts.scope);
      } catch (e2) {
        console.error("[lanceStore] searchExhaustive fallback also failed:", e2);
        return [];
      }
    }
  }

  /**
   * Exact, case-insensitive substring match over text_indexed — a plain scalar `.where()`
   * scan, no ANN/FTS tokenization involved at all. Exists because both mechanisms above
   * have real, verified blind spots for this app's actual data (confirmed against a real
   * mailbox, not assumed):
   *  - BM25 (searchExhaustive) tokenizes on whitespace; when a source email concatenates a
   *    name into surrounding text with no separator (e.g. "RiversideTollPlaza" from an
   *    HTML table cell with no space between text nodes), the whole run becomes ONE token.
   *    No fuzziness setting bridges that — fuzziness=2 can't match "riverside" against
   *    "riversidetollplaza", an edit distance far beyond 2.
   *  - Hybrid vector search (search()) can't discriminate AT ALL when many emails share
   *    one template with only a few words substituted: verified on real data, 162
   *    near-identical "Kestrel Bank KESTag transaction alert" emails ALL landed within
   *    cosine distance 0.50-0.59 of a "Riverside" query regardless of which toll plaza
   *    was actually named in each one — no distance threshold separates them, because the
   *    shared boilerplate dominates the embedding far more than the one substituted word.
   * A literal substring check sidesteps both: "riverside" is trivially a substring of
   * "riversidetollplaza" regardless of spacing, and it never touches a vector or a
   * tokenizer. Use for restrict_to_keyword, where the question already named one specific
   * entity and precision matters more than paraphrase recall.
   */
  async searchSubstring(term: string, opts: { limit?: number; scope: LanceScope }): Promise<SearchResult[]> {
    requireScope(opts.scope);
    await this.open();
    if (!this.table || !term.trim()) return [];
    const limit = opts.limit ?? 50000;
    const esc = (s: string) => s.replace(/'/g, "''");
    try {
      const like = `LOWER(text_indexed) LIKE LOWER('%${esc(term.trim())}%')`;
      const rows = await (this.table as any).query()
        .where(opts.scope ? `${like} AND ${scopeClause(opts.scope)}` : like)
        .limit(limit)
        .toArray() as Record<string, unknown>[];
      console.log(`[lanceStore] searchSubstring("${term}") → ${rows.length} row(s)`);
      return withinScope(rows.map((r) => ({
        id:           String(r["id"]           ?? ""),
        subject:      String(r["subject"]      ?? ""),
        sender_email: String(r["sender_email"] ?? ""),
        sender_name:  String(r["sender_name"]  ?? ""),
        domain:       String(r["domain"]       ?? ""),
        folder:       String(r["folder"]       ?? ""),
        folder_type:  String(r["folder_type"]  ?? ""),
        date_unix:    Number(r["date_unix"]    ?? 0),
        year:         Number(r["year"]         ?? 0),
        is_read:      Number(r["is_read"]      ?? 0),
        size:         Number(r["size"]         ?? 0),
        text_indexed: String(r["text_indexed"] ?? ""),
        score:        0.5,
      })), opts.scope);
    } catch (e) {
      console.error("[lanceStore] searchSubstring failed:", (e as Error).message);
      return [];
    }
  }

  async indexedIds(mailboxId: string): Promise<Set<string>> {
    await this.open();
    if (!this.table) return new Set();
    try {
      const rows = await (this.table as any).query().where(mailboxClause(mailboxId)).select(["id"]).toArray();
      return new Set((rows as Record<string, unknown>[]).map((r) => String(r["id"])));
    } catch {
      return new Set();
    }
  }

  /**
   * Every indexed mail's tags as the column currently holds them.
   *
   * Reads two columns, so this is a narrow columnar scan rather than a table read. The `select` is not
   * an optimisation but a requirement: a list column read off a full-row scan comes back as an Arrow
   * Vector whose elements don't resolve (verified on 0.30 — it yields an empty list for a populated row),
   * while the same column selected by name is correct. Either way it is a Vector, never a JS array, so
   * `Array.isArray` is the wrong check and `Array.from` is the right one.
   */
  async readTags(): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (!(await this.hasTagColumn()) || !this.table) return out;
    const rows = await (this.table as any).query().select(["id", TAGS_COLUMN]).toArray() as Record<string, unknown>[];
    for (const r of rows) {
      const raw = r[TAGS_COLUMN] as Iterable<unknown> | null | undefined;
      const list = raw == null ? [] : [...raw].filter((v) => v != null).map(String);
      out.set(String(r["id"]), normalizeLanceTags(list));
    }
    return out;
  }

  /**
   * Make the column match `desired` (mail id → tags; anything absent is cleared).
   *
   * `update` sets ONE value across every matched row, so the work is grouped by resulting tag set and
   * issued as one statement per distinct set — a 5,000-mail bulk tag costs one update, not 5,000. Only
   * rows that actually differ are touched, so a reconcile with nothing to do writes nothing at all.
   *
   * `mergeInsert` is deliberately not used: `whenMatchedUpdateAll` replaces the whole row, which would
   * resend the 768-float vector and the full body text per mail and invalidate the FTS index.
   */
  async reconcileTags(desired: ReadonlyMap<string, readonly string[]>): Promise<{ changed: number; groups: number; skipped: boolean }> {
    if (!(await this.hasTagColumn()) || !this.table) return { changed: 0, groups: 0, skipped: true };
    const current = await this.readTags();

    // Group the mails whose stored tags differ from what they should be, keyed by the target set.
    const byTarget = new Map<string, string[]>();
    for (const [id, now] of current) {
      const want = normalizeLanceTags(desired.get(id) ?? []);
      if (want.join("\u0000") === now.join("\u0000")) continue;
      const key = want.join("\u0000");
      (byTarget.get(key) ?? byTarget.set(key, []).get(key)!).push(id);
    }
    if (!byTarget.size) return { changed: 0, groups: 0, skipped: false };

    // A pathological spread of distinct tag combinations would mean one statement each. Bail instead of
    // issuing hundreds of writes: the caller leaves the epoch mismatched, so scopes keep using id lists.
    if (byTarget.size > MAX_TAG_UPDATE_GROUPS) {
      console.warn(`[lanceStore] ${byTarget.size} distinct tag sets to write (max ${MAX_TAG_UPDATE_GROUPS}) — skipping tag sync`);
      return { changed: 0, groups: byTarget.size, skipped: true };
    }

    let changed = 0;
    for (const [key, ids] of byTarget) {
      const tags = key ? key.split("\u0000") : [];
      for (let i = 0; i < ids.length; i += 1000) {
        const where = idScopeClause(new Set(ids.slice(i, i + 1000)));
        // An empty set goes through valuesSql: a literal [] has no element type for the binding to infer.
        if (tags.length) await (this.table as any).update({ where, values: { [TAGS_COLUMN]: tags } });
        else await (this.table as any).update({ where, valuesSql: { [TAGS_COLUMN]: "arrow_cast(make_array(), 'List(Utf8)')" } });
      }
      changed += ids.length;
    }
    await this._ensureTagIndex();   // keep the bitmap in step with the values
    this._indexVersion++;
    console.log(`[lanceStore] tag sync: ${changed} mail(s) updated in ${byTarget.size} statement(s)`);
    return { changed, groups: byTarget.size, skipped: false };
  }

  // Bumped on every write that can change query results (new rows, deletes, reset).
  // Cheap, coarse-grained "has the index changed since X" signal — anything caching a
  // query result by question text can key on this too, so a rescan invalidates it for
  // free instead of needing its own bespoke invalidation hook.
  private _indexVersion = 0;
  get indexVersion(): number { return this._indexVersion; }

  /**
   * True when the index actually contains email body text (Full Content mode).
   * buildText() appends the body after a blank line, so a "\n\n" separator in
   * text_indexed means that record carries body content. Cached after first check.
   */
  private _hasBodyCache = new Map<string, boolean>();   // per account — one account's indexing must not change another's answer
  async hasBodyContent(mailboxId: string): Promise<boolean> {
    const cached = this._hasBodyCache.get(mailboxId);
    if (cached !== undefined) return cached;
    await this.open();
    if (!this.table) return false;
    try {
      const rows = await (this.table as any)
        .query()
        .where(mailboxClause(mailboxId))
        .select(["text_indexed"])
        .toArray() as Record<string, unknown>[];
      const found = rows.some((r) => String(r["text_indexed"] ?? "").includes("\n\n"));
      this._hasBodyCache.set(mailboxId, found);
      return found;
    } catch {
      return false;
    }
  }

  /** Invalidate the body-content cache (call after (re)indexing). */
  invalidateBodyCache(): void { this._hasBodyCache.clear(); this._profileCache = null; }

  /**
   * Compact factual profile of what's actually in the index — top sender domains,
   * folders, and the year range. Injected into the agent prompt so it picks REAL
   * domain/folder filters instead of guessing (e.g. it sees camsonline.com exists
   * for mutual funds rather than inventing kestrelbank.com). Cached; invalidated on writes.
   */
  private _profileCache: { total: number; years: number[]; folders: Array<{ folder: string; count: number }>; domains: Array<{ domain: string; count: number }> } | null = null;
  async getIndexProfile(topDomains = 30, filter?: MailboxFilter | null): Promise<NonNullable<typeof this._profileCache>> {
    // The cache holds the whole-index profile only; a scoped profile is computed fresh.
    if (!filter && this._profileCache) return this._profileCache;
    const scope = filter ? filterScope(filter) : null;
    await this.open();
    if (!this.table) return { total: 0, years: [], folders: [], domains: [] };
    try {
      let pq = (this.table as any).query().select(["id", "folder", "domain", "year"]);
      if (filter) pq = pq.where(filterClause(filter));
      const rows = withinScope(
        (await pq.toArray() as Record<string, unknown>[]).map((r) => ({ ...r, id: String(r["id"] ?? "") })),
        scope,
      ) as Record<string, unknown>[];
      const fMap = new Map<string, number>();
      const dMap = new Map<string, number>();
      const yearSet = new Set<number>();
      for (const r of rows) {
        const f = String(r["folder"] ?? "");
        const d = String(r["domain"] ?? "").toLowerCase();
        const y = Number(r["year"]);
        if (f) fMap.set(f, (fMap.get(f) ?? 0) + 1);
        if (d && d !== "unknown") dMap.set(d, (dMap.get(d) ?? 0) + 1);
        if (y) yearSet.add(y);
      }
      const sortDesc = (m: Map<string, number>) =>
        [...m.entries()].sort((a, b) => b[1] - a[1]);
      const profile = {
        total: rows.length,
        years: [...yearSet].sort((a, b) => b - a),
        folders: sortDesc(fMap).map(([folder, count]) => ({ folder, count })),
        domains: sortDesc(dMap).slice(0, topDomains).map(([domain, count]) => ({ domain, count })),
      };
      if (!scope) this._profileCache = profile;
      return profile;
    } catch {
      return { total: 0, years: [], folders: [], domains: [] };
    }
  }

  async getStats(filter: MailboxFilter): Promise<LanceStats> {
    const scope = filterScope(filter);
    await this.open();
    if (!this.table) return { total: 0, folders: [], domains: 0, years: [] };
    try {
      let sq = (this.table as any).query().select(["id", "folder", "domain", "year"]);
      sq = sq.where(filterClause(filter));
      const rows = withinScope(
        (await sq.toArray() as Record<string, unknown>[]).map((r) => ({ ...r, id: String(r["id"] ?? "") })),
        scope,
      ) as Record<string, unknown>[];
      const folders = [...new Set(rows.map((r) => String(r["folder"])))];
      const domains = new Set(rows.map((r) => String(r["domain"]))).size;
      const years   = [...new Set(rows.map((r) => Number(r["year"])))].sort((a, b) => b - a);
      return { total: rows.length, folders, domains, years };
    } catch {
      return { total: 0, folders: [], domains: 0, years: [] };
    }
  }

  async getFolderStats(mailboxId: string): Promise<Array<{ folder: string; count: number }>> {
    await this.open();
    if (!this.table) return [];
    try {
      const rows = await (this.table as any).query().where(mailboxClause(mailboxId)).select(["folder"]).toArray() as Record<string, unknown>[];
      const map  = new Map<string, number>();
      for (const r of rows) {
        const f = String(r["folder"]);
        map.set(f, (map.get(f) ?? 0) + 1);
      }
      return [...map.entries()]
        .map(([folder, count]) => ({ folder, count }))
        .sort((a, b) => b.count - a.count);
    } catch {
      return [];
    }
  }

  /**
   * Per-folder index breakdown straight from LanceDB (the search source of truth).
   * `count` = vectors in that folder, `bodyCount` = those that include body text
   * (Full Content mode — detected via the "\n\n" separator in text_indexed).
   * Use this instead of the SQLite mirror, whose ids don't match across scan modes.
   */
  async getFolderBreakdown(mailboxId: string): Promise<Array<{ folder: string; count: number; bodyCount: number }>> {
    await this.open();
    if (!this.table) return [];
    try {
      const rows = await (this.table as any)
        .query().where(mailboxClause(mailboxId)).select(["folder", "text_indexed"]).toArray() as Record<string, unknown>[];
      const map = new Map<string, { count: number; bodyCount: number }>();
      for (const r of rows) {
        const f = String(r["folder"] ?? "");
        const e = map.get(f) ?? { count: 0, bodyCount: 0 };
        e.count++;
        if (String(r["text_indexed"] ?? "").includes("\n\n")) e.bodyCount++;
        map.set(f, e);
      }
      return [...map.entries()].map(([folder, v]) => ({ folder, count: v.count, bodyCount: v.bodyCount }));
    } catch {
      return [];
    }
  }

  async getAllRows(mailboxId: string): Promise<Array<{
    subject: string; domain: string; folder: string; sender_email: string;
    sender_name: string; date_unix: number; size: number; is_read: number;
  }>> {
    await this.open();
    if (!this.table) return [];
    try {
      const rows = await (this.table as any).query()
        .where(mailboxClause(mailboxId))
        .select(["subject", "domain", "folder", "sender_email", "sender_name", "date_unix", "size", "is_read"])
        .toArray() as Record<string, unknown>[];
      return rows.map((r) => ({
        subject:      String(r["subject"]      ?? ""),
        domain:       String(r["domain"]       ?? ""),
        folder:       String(r["folder"]       ?? ""),
        sender_email: String(r["sender_email"] ?? ""),
        sender_name:  String(r["sender_name"]  ?? ""),
        date_unix:    Number(r["date_unix"]    ?? 0),
        size:         Number(r["size"]         ?? 0),
        is_read:      Number(r["is_read"]      ?? 0),
      }));
    } catch {
      return [];
    }
  }


  async topSenders(opts: { limit?: number; yearFrom?: number; yearTo?: number; scope: LanceScope }): Promise<Array<{
    sender_name: string; sender_email: string; domain: string;
    email_count: number; unread_count: number; last_seen_unix: number; total_bytes: number;
  }>> {
    requireScope(opts.scope);
    await this.open();
    if (!this.table) return [];
    try {
      const filters: string[] = [];
      if (opts.yearFrom) filters.push(`year >= ${opts.yearFrom}`);
      if (opts.yearTo)   filters.push(`year <= ${opts.yearTo}`);

      if (opts.scope) filters.push(scopeClause(opts.scope));
      let q = (this.table as any).query().select(["id", "sender_email", "sender_name", "domain", "date_unix", "is_read", "size"]);
      if (filters.length) q = q.where(filters.join(" AND "));
      const rows = withinScope(
        (await q.toArray() as Record<string, unknown>[]).map((r) => ({ ...r, id: String(r["id"] ?? "") })),
        opts.scope,
      ) as Record<string, unknown>[];

      const map = new Map<string, { name: string; domain: string; count: number; unread: number; last: number; bytes: number }>();
      for (const r of rows) {
        const email = String(r["sender_email"] ?? "");
        const entry = map.get(email);
        if (entry) {
          entry.count++;
          if (!r["is_read"]) entry.unread++;
          const t = Number(r["date_unix"]);
          if (t > entry.last) entry.last = t;
          entry.bytes += Number(r["size"]) || 0;
        } else {
          map.set(email, {
            name:   String(r["sender_name"] ?? ""),
            domain: String(r["domain"]      ?? ""),
            count:  1,
            unread: r["is_read"] ? 0 : 1,
            last:   Number(r["date_unix"] ?? 0),
            bytes:  Number(r["size"]      ?? 0),
          });
        }
      }
      return [...map.entries()]
        .map(([email, v]) => ({
          sender_email:  email,
          sender_name:   v.name,
          domain:        v.domain,
          email_count:   v.count,
          unread_count:  v.unread,
          last_seen_unix: v.last,
          total_bytes:   v.bytes,
        }))
        .sort((a, b) => b.email_count - a.email_count)
        .slice(0, opts.limit ?? 20);
    } catch {
      return [];
    }
  }

  async topDomains(opts: { limit?: number; yearFrom?: number; yearTo?: number; scope: LanceScope }): Promise<Array<{
    domain: string; email_count: number; sender_count: number; unread_count: number; total_bytes: number;
  }>> {
    requireScope(opts.scope);
    await this.open();
    if (!this.table) return [];
    try {
      const filters: string[] = [];
      if (opts.yearFrom) filters.push(`year >= ${opts.yearFrom}`);
      if (opts.yearTo)   filters.push(`year <= ${opts.yearTo}`);

      if (opts.scope) filters.push(scopeClause(opts.scope));
      let q = (this.table as any).query().select(["id", "domain", "sender_email", "is_read", "size"]);
      if (filters.length) q = q.where(filters.join(" AND "));
      const rows = withinScope(
        (await q.toArray() as Record<string, unknown>[]).map((r) => ({ ...r, id: String(r["id"] ?? "") })),
        opts.scope,
      ) as Record<string, unknown>[];

      const map = new Map<string, { senders: Set<string>; count: number; unread: number; bytes: number }>();
      for (const r of rows) {
        const domain = String(r["domain"] ?? "");
        if (!domain || domain === "null") continue;
        const entry = map.get(domain);
        if (entry) {
          entry.senders.add(String(r["sender_email"] ?? ""));
          entry.count++;
          if (!r["is_read"]) entry.unread++;
          entry.bytes += Number(r["size"]) || 0;
        } else {
          map.set(domain, {
            senders: new Set([String(r["sender_email"] ?? "")]),
            count:   1,
            unread:  r["is_read"] ? 0 : 1,
            bytes:   Number(r["size"] ?? 0),
          });
        }
      }
      return [...map.entries()]
        .map(([domain, v]) => ({
          domain,
          email_count:  v.count,
          sender_count: v.senders.size,
          unread_count: v.unread,
          total_bytes:  v.bytes,
        }))
        .sort((a, b) => b.email_count - a.email_count)
        .slice(0, opts.limit ?? 20);
    } catch {
      return [];
    }
  }

  /** Delete one account's vectors whose folder matches one of the given folder names. */
  async deleteByFolders(mailboxId: string, folders: string[]): Promise<number> {
    if (!folders.length || !this.table) return 0;
    try {
      const escaped = folders.map((f) => `'${f.replace(/'/g, "''")}'`).join(", ");
      const before = await (this.table as any).countRows();
      await (this.table as any).delete(`${mailboxClause(mailboxId)} AND folder IN (${escaped})`);
      const after = await (this.table as any).countRows();
      this._hasBodyCache.clear();
      this._profileCache = null;
      this._ftsReady     = false;
      this._indexVersion++;
      // Compact: physically remove tombstoned files so indexedIds() and
      // disk usage reflect reality immediately after the wipe.
      try { await (this.table as any).cleanupOldVersions(); } catch { /* non-fatal */ }
      return before - after;
    } catch {
      return 0;
    }
  }

  /** Delete the vectors for specific mail ids, so re-embedding them replaces rather than duplicates. */
  async deleteByIds(mailboxId: string, ids: string[]): Promise<number> {
    await this.open();
    if (!mailboxId || !ids.length || !this.table) return 0;
    try {
      const before = await (this.table as any).countRows();
      for (let i = 0; i < ids.length; i += 1000) {
        // Only this account's rows: an id that happens to exist in another account's index is left alone.
        const clause = `${mailboxClause(mailboxId)} AND ${idScopeClause(new Set(ids.slice(i, i + 1000)))}`;
        await (this.table as any).delete(clause);
      }
      const after = await (this.table as any).countRows();
      this._hasBodyCache.clear();
      this._profileCache = null;
      this._ftsReady     = false;
      this._indexVersion++;
      return before - after;
    } catch {
      return 0;
    }
  }

  /** Delete every vector belonging to one account — the unit all resets work in. Other accounts are untouched. */
  async deleteByMailbox(mailboxId: string): Promise<number> {
    await this.open();
    if (!this.table) return 0;
    try {
      const before = await (this.table as any).countRows();
      await (this.table as any).delete(mailboxClause(mailboxId));
      const after = await (this.table as any).countRows();
      this._hasBodyCache.clear();
      this._profileCache = null;
      this._ftsReady     = false;
      this._indexVersion++;
      try { await (this.table as any).cleanupOldVersions(); } catch { /* non-fatal */ }
      return before - after;
    } catch {
      return 0;
    }
  }

  /**
   * Drops the table for EVERY account. No production path uses this — resets are per-account
   * (`deleteByMailbox`). Kept for tests and for a future explicit "wipe the whole index" action.
   */
  async reset(): Promise<void> {
    const db = await this.ensureDb();
    try { await db.dropTable(TABLE_NAME); } catch { /* already gone */ }
    this.table = null;
    this._tagColumn = null;
    this._hasBodyCache.clear();
    this._profileCache = null;
    this._ftsReady     = false;
    this._indexVersion++;
  }
}

export const lanceStore = new LanceStore();
