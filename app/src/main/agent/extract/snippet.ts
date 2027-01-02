/**
 * The only mail text that ever reaches a model is a short snippet, ≤ SNIPPET_CHARS per mail: the subject, then the
 * lines that carry the question's words (and the words next to the value, when the search loop named them).
 */

export const SNIPPET_CHARS = 300;
/** How much of a stored body is read to pick a snippet from. */
export const MAX_BODY_CHARS = 20_000;

const stem = (w: string) => w.toLowerCase().replace(/(ies)$/, "y").replace(/s$/, "");

/** Words worth looking for in a line: the field name and the question, without filler. */
export function snippetTerms(...texts: string[]): string[] {
  const stop = new Set(["the", "and", "per", "list", "their", "number", "total", "what", "which", "how", "many", "show", "give", "with", "from", "that", "this", "have", "mail", "mails", "email", "emails"]);
  const words = texts.join(" ").toLowerCase().match(/[a-z]{3,}/g) ?? [];
  return [...new Set(words.filter((w) => !stop.has(w)).map(stem))];
}

/** No line may take more than this, so one long line can't use up the whole snippet. */
const LINE_CHARS = 120;

/**
 * A body's lines with what carries no facts removed: links (a tracking URL alone can fill 300 chars), divider runs,
 * labels left empty by a removed link ("View job:"), blank and repeated lines.
 */
export function cleanLines(body: string, lineCap = Infinity): string[] {
  return [...new Set(body.split(/\r?\n/)
    .map((l) => l.replace(/https?:\/\/\S+/g, "").replace(/[-=_*~]{3,}/g, " ").replace(/\s+/g, " ").trim().slice(0, lineCap))
    .filter((l) => /[\p{L}\p{N}]/u.test(l) && !/:$/.test(l)))];
}

/**
 * Lines that repeat across most emails of a set — greetings, the sender's footer, the user's own address. They usually
 * state nothing about any ONE email, so a snippet takes them last: what varies (an amount, an item) fills it first.
 * Last, not never: when every email states the same value ("Location: Lima, Peru" in all of them) that line repeats
 * too, and is still read. Needs at least 3 bodies to tell; returns an empty set otherwise.
 */
export function boilerplateLines(bodies: string[], share = 0.6): Set<string> {
  if (bodies.length < 3) return new Set();
  const seen = new Map<string, number>();
  for (const b of bodies) for (const l of new Set(cleanLines(b, LINE_CHARS))) seen.set(l, (seen.get(l) ?? 0) + 1);
  return new Set([...seen].filter(([, n]) => n / bodies.length >= share).map(([l]) => l));
}

/**
 * A mail's snippet: its subject, then lines with the terms, then "Label: value" lines, then the start of the mail —
 * each group with the `repeated` lines (boilerplateLines) moved to the end.
 * `subject`, when given, leads the snippet: some mail states the fact only there ("your application was sent to Acme Group").
 */
export function snippetFor(body: string, terms: string[], max = SNIPPET_CHARS, subject?: string, repeated: Set<string> = new Set()): string {
  const lines = cleanLines(body, LINE_CHARS);
  const score = (l: string) => terms.filter((t) => l.toLowerCase().includes(t)).length;
  const hit = lines.filter((l) => score(l) > 0).sort((a, b) => score(b) - score(a));   // stable: ties keep mail order
  const kv = lines.filter((l) => /^[^:]{2,40}:\s*\S/.test(l) && !hit.includes(l));
  // then the start of the mail, where notifications state what they are about
  const head = lines.filter((l) => !hit.includes(l) && !kv.includes(l));
  // Whole lines only: a value cut mid-word ("Engineering Mana") is worse than one left for the next line.
  let text = subject ? `Subject: ${subject}`.slice(0, max) : "";
  const ordered = [...hit, ...kv, ...head];
  for (const l of [...ordered.filter((l) => !repeated.has(l)), ...ordered.filter((l) => repeated.has(l))]) {
    const next = text ? `${text} | ${l}` : l;
    if (next.length <= max) text = next;
    else if (!text) text = l.slice(0, max);
  }
  return text;
}
