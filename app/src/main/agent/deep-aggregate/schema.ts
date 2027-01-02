/**
 * The fields block for the Planner: what has already been read out of this account's mail, so it reuses a
 * field's name (and so its cache) instead of inventing a new wording for the same thing.
 */

import { inboxPieDb } from "../../db/inboxpie-db";

export async function buildFieldsBlock(mailboxId: string): Promise<string> {
  const fields = inboxPieDb.getKnownFields(mailboxId);
  if (!fields.length) return "  (none yet)";
  return fields.map((f) => `  ${f.field}: ${f.mails} emails`).join("\n");
}
