import { describe, it, expect } from "vitest";

import { decodeBodyPart, extractBodyText } from "./email-parser";

const msg = (headers: string[], body: string) => Buffer.from(headers.join("\r\n") + "\r\n\r\n" + body, "binary");

describe("extractBodyText decodes the way the message says", () => {
  it("quoted-printable UTF-8 becomes real characters, not Latin-1 mojibake", () => {
    const m = msg(["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable"], "It=E2=80=99s caf=C3=A9");
    expect(extractBodyText(m)).toBe("It’s café");
  });

  it("reads a Latin-1 part in its own charset", () => {
    const m = msg(["Content-Type: text/plain; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable"], "caf=E9");
    expect(extractBodyText(m)).toBe("café");
  });

  it("reads a Shift-JIS base64 part in its own charset", () => {
    const b64 = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]).toString("base64");
    const m = msg(["Content-Type: text/plain; charset=shift_jis", "Content-Transfer-Encoding: base64"], b64);
    expect(extractBodyText(m)).toBe("日本語");
  });

  it("an unknown charset falls back to UTF-8 instead of throwing", () => {
    const m = msg(["Content-Type: text/plain; charset=x-nonsense"], "plain ascii");
    expect(extractBodyText(m)).toBe("plain ascii");
  });

  it("keeps the line breaks of an HTML-only mail", () => {
    const m = msg(["Content-Type: text/html; charset=utf-8"], "<p>First</p><p>Second</p>");
    expect(extractBodyText(m)).toBe("First\nSecond");
  });
});

describe("decodeBodyPart (one part fetched on its own)", () => {
  it("applies the part's encoding and charset", () => {
    expect(decodeBodyPart(Buffer.from("caf=C3=A9"), "quoted-printable", "utf-8")).toBe("café");
  });
});
