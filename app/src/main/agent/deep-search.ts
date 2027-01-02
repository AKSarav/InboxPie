/**
 * Deep search — on-device vectors for the mail the user picked, so search also finds it by meaning.
 *
 * The user adds senders, domains or single emails (inclusion rules, restored from Virtual Box). This job embeds those
 * emails with the local model (embeddings.ts, bge-base — never the user's cloud model): with the body once the content
 * download has stored it, from subject/sender/domain until then. `meaningMatches` is what semantic_search calls; it
 * returns nothing — and costs nothing — when Deep search is off, empty, or the model isn't loaded yet.
 */

import { inboxPieDb } from "../db/inboxpie-db";
import { lanceStore, LANCE_SUPPORTED } from "../db/lance-store";
import { buildVectorIndex } from "./indexer";
import { embedText, isEmbeddingReady } from "./embeddings";
import { rerank, isRerankerReady } from "./reranker";

const CHUNK = 200;
/** Every Deep search vector carries this tag, so a search filters on one indexed column instead of an id list. */
const DEEP_TAG = "deepsearch";
const CANDIDATES = 20;
/**
 * A meaning hit is kept when the reranker scores it at least MEANING_FLOOR and at least a quarter of the best hit. The
 * reranker's scores are not calibrated for email (measured on real mail: related queries top out at 0.06–0.93,
 * unrelated ones at ≤ 0.004), so a fixed high bar drops correct hits — the floor only stops queries nothing matches.
 */
const MEANING_FLOOR = 0.02;
const MEANING_MAX = 10;
/** Without the reranker, vector order alone is noisy: add only a few. */
const MEANING_MAX_UNRANKED = 5;

export const isDeepSearchEnabled = () => LANCE_SUPPORTED && inboxPieDb.getPreference("vector_index_enabled", "yes") !== "no";

/** Embeds the account's Deep search mail that needs it, and drops vectors of mail taken out. Returns how many were embedded. */
export async function indexDeepSearch(
  mailboxId: string,
  shouldCancel: () => boolean,
  build: typeof buildVectorIndex = buildVectorIndex,
): Promise<number> {
  inboxPieDb.syncInclusionFlags(mailboxId);   // sender and domain rules pick up mail that arrived since
  const removed = inboxPieDb.getRemovedDeepSearchIds(mailboxId);
  if (removed.length) { await lanceStore.deleteByIds(mailboxId, removed); inboxPieDb.clearVectorFlags(mailboxId, removed); }
  let total = 0;
  while (!shouldCancel()) {
    const rows = inboxPieDb.getDeepSearchMails(mailboxId, CHUNK);
    if (!rows.length) break;
    // buildVectorIndex skips ids that already have vectors — drop them first so a body that arrived later is embedded
    await lanceStore.deleteByIds(mailboxId, rows.map((r) => String(r["id"])));
    let done = 0;
    for (const [mode, list] of [["content", rows.filter((r) => r["body"])], ["metadata", rows.filter((r) => !r["body"])]] as const) {
      if (!list.length) continue;
      const res = await build(mailboxId, list.map((r) => ({ ...r, tags: [DEEP_TAG] })), mode, () => {}, shouldCancel);
      inboxPieDb.markMailsVectorIndexed(res.indexedIds, mode);
      done += res.indexed;
    }
    total += done;
    if (!done) break;   // the model can't embed right now — try again on the next run instead of spinning
  }
  return total;
}

export interface MeaningMatches { ids: string[]; searched: number; reranked: boolean }

/** Deep search mail that matches `query` by meaning, best first — null when Deep search can't take part. */
export async function meaningMatches(
  mailboxId: string,
  query: string,
  opts: { yearFrom?: number; yearTo?: number; domain?: string } = {},
): Promise<MeaningMatches | null> {
  if (!isDeepSearchEnabled() || !isEmbeddingReady()) return null;
  const ids = new Set(inboxPieDb.getDeepSearchIndexedIds(mailboxId));
  if (!ids.size) return null;
  const candidates = await lanceStore.search(await embedText(query), {
    limit: CANDIDATES, yearFrom: opts.yearFrom, yearTo: opts.yearTo, domain: opts.domain, queryText: query,
    scope: { mailboxId, ids, lanceTags: [DEEP_TAG] },
  });
  if (!candidates.length) return { ids: [], searched: ids.size, reranked: false };
  if (isRerankerReady()) {
    try {
      const scores = await rerank(query, candidates.map((c) => c.text_indexed ?? ""));
      const top = Math.max(0, ...scores);
      const kept = candidates.map((c, i) => ({ id: String(c.id), s: scores[i] ?? 0 })).filter((x) => x.s >= MEANING_FLOOR && x.s >= top / 4)
        .sort((a, b) => b.s - a.s).slice(0, MEANING_MAX);
      return { ids: kept.map((x) => x.id), searched: ids.size, reranked: true };
    } catch { /* fall through to vector order */ }
  }
  return { ids: candidates.slice(0, MEANING_MAX_UNRANKED).map((c) => String(c.id)), searched: ids.size, reranked: false };
}
