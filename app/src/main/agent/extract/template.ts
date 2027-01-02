/**
 * A kind of mail: the sender's domain plus the subject with everything that varies blanked out — alerts, receipts and
 * statements of one kind share it. The kind check (relevance.ts) shows the model one line per kind instead of per mail.
 */

export function templateKey(sender: string, subject: string): string {
  const domain = (sender.match(/@([^>\s]+)/)?.[1] ?? sender).toLowerCase().replace(/[>\s]+$/, "");
  const skeleton = subject
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "URL")
    .replace(/[\w.+-]+@[\w.-]+/g, "EMAIL")
    .replace(/(["'“‘]).+?["'”’]/g, "STR")
    .replace(/\b[0-9a-f]{8,}\b/g, "HEX")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  return `${domain}|${skeleton}`;
}
