/**
 * The account an AgentChat question is about.
 *
 * Every question searches ALL mail of the ACTIVE ACCOUNT — never another account's — by metadata and body search
 * (deep-aggregate/find-all.ts), reading bodies on demand. The scope is that account's mail ids plus a cache key.
 * There is no index: nothing has to be prepared before asking.
 */

import { createHash } from "node:crypto";
import { inboxPieDb } from "../db/inboxpie-db";

export interface AgentScope {
  /** The active account this scope belongs to — mailboxes.id. */
  mailboxId: string;
  /** Every mail id of the account. */
  ids: ReadonlySet<string>;
  /** Identity for the answer cache: moves on when mail arrives or is removed. */
  key: string;
}

export function buildAgentScope(mailboxId: string): AgentScope {
  const ids = new Set(inboxPieDb.getMailboxMailIds(mailboxId));
  const fingerprint = createHash("sha1").update(`${ids.size}\n${[...ids].join("\n")}`).digest("hex").slice(0, 12);
  return { mailboxId, ids, key: `${mailboxId}#${fingerprint}` };
}

/** Agent tools must never run unpinned to an account, so fail loudly instead of searching across accounts. */
export function requireScope(scope: AgentScope | null | undefined): AgentScope {
  if (!scope) throw new Error("Agent invoked without an account scope — refusing an unscoped search.");
  return scope;
}

/** Appended to the ReAct system prompt. */
export function buildScopeBlock(scope: AgentScope): string {
  return [
    "",
    `ACTIVE SCOPE: every email in this account (${scope.ids.size}). Nothing is pre-indexed: semantic_search matches`,
    "subject, sender and domain words and searches email bodies, and the top results carry a short excerpt.",
    "Search with several different words before concluding something isn't there.",
    "",
  ].join("\n");
}

/** Told to the deep-aggregate Planner. */
export function buildPlannerScopeNote(scope: AgentScope): string {
  return [
    `ACTIVE SCOPE: every email in this account (${scope.ids.size}). Emails are found by matching words in their`,
    "SUBJECT, SENDER NAME, SENDER ADDRESS, DOMAIN and BODY. Fill \"search_terms\" with the words those emails would",
    "carry (brand, service, kind of notice, synonyms). Fill \"value_hints\" with words likely on the same line as",
    "each value in the body. Date filters (year_from/year_to) still apply as usual.",
    "",
  ].join("\n");
}

/** One line for the aggregation Summarizer. */
export function buildSummarizerScopeNote(_scope: AgentScope): string {
  return "Scope: this answer searched all mail in this account.\n";
}
