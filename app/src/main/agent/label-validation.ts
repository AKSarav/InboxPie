/**
 * What a user may type into a tag, category name or keyword.
 *
 * These values end up compiled into regular expressions (the By Category matcher anchors each keyword at
 * word boundaries), so the character set is deliberately narrow. Users never write regex: they type
 * literals, and anything with regex meaning that a label does not need — `* ? ^ $ { } ( ) | [ ] \` — is
 * rejected at the boundary. That removes grouping and quantifiers, which are both the catastrophic-
 * backtracking hazard and meaningless in a label. Node offers no regex timeout, so a pattern like `(a+)+$`
 * running over every email would hang the main process with no recovery.
 *
 * Escaping at the point of compilation is the second layer; neither is trusted alone.
 */

/**
 * Unicode letters, numbers AND combining marks, so non-English labels work. The marks are not optional:
 * Indic vowel signs (the ே and ை in "வேலை"), and Arabic and Hebrew diacritics, are category M rather than
 * L, so leaving them out rejects most non-Latin scripts outright.
 *
 * Plus the punctuation that appears in real labels — `c++`, `C#`, `.NET`, `node.js`, `AT&T`, `COVID-19`,
 * `wi-fi`, `o'brien`, `TCP/IP`. `401(k)` is the one realistic casualty; `401k` works.
 */
const LABEL_ALLOWED = /^[\p{L}\p{N}\p{M} .+#&\-_'/]+$/u;
/** Checked first so the message can name the offending character. */
const LABEL_REJECTED = /[*?^${}()|[\]\\]|[\u0000-\u001f\u007f]/u;

export const MAX_LABEL_LENGTH = 64;

export type Validation = { ok: true; value: string } | { ok: false; error: string };

/** Collapse whitespace and trim, so a label and the text it is matched against normalise alike. */
export const normalizeText = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").trim();

/** Validate a tag, category name or keyword. Rejects rather than strips, so `c++` never becomes `c`. */
export function validateLabel(raw: unknown): Validation {
  const value = normalizeText(raw).slice(0, MAX_LABEL_LENGTH).trim();
  if (!value) return { ok: false, error: "Cannot be empty." };
  const bad = value.match(LABEL_REJECTED);
  if (bad) return { ok: false, error: `The character "${bad[0]}" is not allowed here.` };
  if (!LABEL_ALLOWED.test(value)) return { ok: false, error: "Only letters, numbers and . + # & - _ ' / are allowed." };
  return { ok: true, value };
}
