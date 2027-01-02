/**
 * The ReAct tools for AgentChat, backed by SQLite metadata search over all mail of the account. The model gets
 * metadata for every hit and a ≤300-char excerpt for the top few; bodies it needs are fetched from the mail source
 * on demand (and kept).
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { inboxPieDb } from "../db/inboxpie-db";
import * as analytics from "../analytics";
import { fetchContentForEmails, searchBodiesAtSource } from "./content-fetcher";
import { snippetFor, snippetTerms, SNIPPET_CHARS, MAX_BODY_CHARS } from "./extract/snippet";
import { SEMANTIC_SEARCH_CONTENT_CAP as CONTENT_CAP } from "./constants";
import { wellFormed } from "./llm-json";
import type { AgentScope } from "./scope";
import { meaningMatches } from "./deep-search";

/** Metadata rows handed to the model per search: ~100 chars each. */
const ROWS_CAP = 100;

/** Words worth matching in subject/sender: the keyword as a phrase, then the query's own words. */
export function searchTermsOf(query: string, keyword?: string): string[] {
  return [...new Set([keyword?.trim() ?? "", ...snippetTerms(query)].filter((t) => t.length >= 2))];
}

export function makeAllMailSearch(scope: AgentScope, onFound?: (hits: Array<{ id: string; relevance: string }>) => void) {
  return tool(
    async ({ query, keyword, year_from, year_to, domain, sender_email }) => {
      try {
        const terms = searchTermsOf(query, keyword);
        let ids = inboxPieDb.searchMailsMeta(scope.mailboxId, terms, { yearFrom: year_from, yearTo: year_to, domain, limit: 5000 });
        // Then mail that has the words only in its body: text already read here, and the mail source's own search.
        const dates = { yearFrom: year_from, yearTo: year_to };
        const inMeta = new Set(ids);
        const bodyOnly = new Set([...inboxPieDb.searchStoredBodies(scope.mailboxId, terms, dates), ...await searchBodiesAtSource(scope.mailboxId, terms, dates)]
          .filter((id) => !inMeta.has(id)));
        // Deep search: the mail the user picked, matched by meaning too (nothing when Deep search is off or empty)
        const meaning = await meaningMatches(scope.mailboxId, keyword ? `${query} ${keyword}` : query, { yearFrom: year_from, yearTo: year_to, domain }).catch(() => null);
        const byMeaning = new Set(meaning?.ids ?? []);
        const wordHits = new Set([...ids, ...bodyOnly]);
        const meaningOnly = [...byMeaning].filter((id) => !wordHits.has(id));
        ids = [...ids, ...meaningOnly, ...bodyOnly];
        const relevanceOf = (id: string) => byMeaning.has(id) ? (wordHits.has(id) ? "words + meaning" : "found by meaning") : bodyOnly.has(id) ? "words in body" : "matched words";
        let headers = inboxPieDb.getMailHeaders(ids);
        if (sender_email) headers = headers.filter((h) => h.sender.toLowerCase().includes(sender_email.toLowerCase()));
        const total = headers.length;
        headers = headers.slice(0, ROWS_CAP);
        ids = headers.map((h) => h.id);
        if (!ids.length) return JSON.stringify({ results: [], message: `No emails have ${terms.map((t) => `"${t}"`).join(", ")} in their subject, sender or body. Try other words.` });

        const top = ids.slice(0, CONTENT_CAP);
        const stored = inboxPieDb.getStoredBodyPreviews(top, 1);
        const missing = top.filter((id) => !stored.has(id));
        if (missing.length) await fetchContentForEmails(missing);
        const bodies = inboxPieDb.getStoredBodyPreviews(top, MAX_BODY_CHARS);
        const lineTerms = snippetTerms(query, keyword ?? "");

        const results = headers.map((h, i) => {
          const row: Record<string, unknown> = { sender: h.sender, subject: h.subject, date: h.date.slice(0, 10), relevance: relevanceOf(h.id) };
          const body = i < CONTENT_CAP ? bodies.get(h.id) : undefined;
          if (body) row["content"] = snippetFor(body, lineTerms, SNIPPET_CHARS);
          return row;
        });
        onFound?.(ids.map((id) => ({ id, relevance: relevanceOf(id) })));
        return wellFormed(JSON.stringify({
          results,
          note: `Matched on subject/sender/domain and body words (${terms.join(", ")}). ${total} emails matched` +
            (total > ROWS_CAP ? `; the first ${ROWS_CAP} are shown, best first — narrow with a year, domain or sender to see others.` : ".") +
            ` The top ${Math.min(CONTENT_CAP, results.length)} include a short 'content' excerpt of the body.` +
            (meaning ? ` Also searched by meaning in the ${meaning.searched} emails the user added to Deep search (${byMeaning.size} matched); absence there says nothing about the rest of the mail.` : ""),
        }));
      } catch (e) {
        return JSON.stringify({ error: "search_failed", message: (e as Error).message });
      }
    },
    {
      name: "semantic_search",
      description: "Find emails across ALL mail of this account by words in their SUBJECT, SENDER NAME, SENDER ADDRESS, DOMAIN or BODY. Put the brand/service and words such emails are titled with in 'query' (e.g. 'kestag toll NETC'). Returns up to 100 emails (sender, subject, date), best first; the top 15 also carry a short 'content' excerpt of the body. If nothing relevant comes back, search again with different words.",
      schema: z.object({
        query: z.string().describe("Words the emails' subject or sender would contain, e.g. 'amazon order shipped'"),
        keyword: z.string().optional().describe("One exact name or phrase to match, e.g. 'Kestrel'"),
        year_from: z.number().optional(),
        year_to: z.number().optional(),
        domain: z.string().optional().describe("Sender domain, e.g. 'amazon.in' — only when certain"),
        sender_email: z.string().optional().describe("Part of the sender address to keep"),
      }),
    },
  );
}

export function makeAllMailStats(scope: AgentScope) {
  return tool(
    async ({ mode, year_from, year_to, limit }) => {
      try {
        const opts = { yearFrom: year_from, yearTo: year_to, limit: limit ?? 20 };
        if (mode === "top_senders") return JSON.stringify({ results: inboxPieDb.getTopForMailbox(scope.mailboxId, "sender", opts).map((r) => ({ sender: r.name, email_count: r.count, size_kb: Math.round(r.size / 1024) })) });
        if (mode === "top_domains") return JSON.stringify({ results: inboxPieDb.getTopForMailbox(scope.mailboxId, "domain", opts).map((r) => ({ domain: r.name, email_count: r.count, size_mb: (r.size / 1048576).toFixed(1) })) });
        const mb = (b: number) => Math.round(b / 1048576);
        const day = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");
        if (mode === "overview") {
          const g = analytics.groupStats(inboxPieDb.getMailFacts(scope.mailboxId));
          return JSON.stringify({ results: [{ total_emails: scope.ids.size, received: g.emails, unread: g.unread, senders: g.senders, size_mb: mb(g.size), oldest: day(g.oldest), newest: day(g.newest) }] });
        }
        if (mode === "by_year" || mode === "by_month") {
          return JSON.stringify({ results: analytics.timeline(scope.mailboxId, mode === "by_year" ? "year" : "month", year_from, year_to)
            .map((r) => ({ period: r.period, emails: r.emails, unread: r.unread, size_mb: mb(r.size) })) });
        }
        if (mode === "by_size") {
          const s = analytics.sizeBreakdown(scope.mailboxId, Math.min(limit ?? 10, 30));
          return JSON.stringify({
            buckets: s.buckets.map((b) => ({ size: b.label, emails: b.emails, size_mb: mb(b.size), select_with: b.minSize ? { min_size_mb: b.minSize / 1048576 } : undefined })),
            largest_emails: s.largest.map((m) => ({ sender: m.senderEmail, subject: m.subject.slice(0, 100), date: day(m.time), size_mb: Math.round(m.size / 104857.6) / 10 })),
          });
        }
        return JSON.stringify({ error: `Unknown mode: ${mode}` });
      } catch (e) {
        return JSON.stringify({ error: (e as Error).message });
      }
    },
    {
      name: "aggregate_stats",
      description: "Rankings and counts over ALL mail of this account, counted in code. top_senders / top_domains: 'who emails me most'. overview: totals, unread, size, date range. by_year / by_month: volume over time (by_month within year_from–year_to). by_size: mail per size bucket and the largest single emails.",
      schema: z.object({
        mode: z.enum(["top_senders", "top_domains", "overview", "by_year", "by_month", "by_size"]),
        year_from: z.number().optional(),
        year_to: z.number().optional(),
        limit: z.number().optional(),
      }),
    },
  );
}

/** What the model is told about the account in All-mail mode (replaces the vector-index profile). */
export function allMailProfileBlock(scope: AgentScope): string {
  const domains = inboxPieDb.getTopForMailbox(scope.mailboxId, "domain", { limit: 30 }).map((d) => `${d.name}(${d.count})`).join(", ");
  return [
    "",
    "MAILBOX PROFILE (use these REAL values — never invent a domain):",
    `- Top sender domains (with counts): ${domains}`,
    "- Search matches subject/sender/body words; the top results carry a short body excerpt in 'content'.",
    "",
  ].join("\n");
}
