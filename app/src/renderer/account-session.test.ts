import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// account-session.js is a plain browser script. Run it against a minimal fake `window` / `document` to test the
// rules the rest of the page relies on: one remembered state per account, and one event per account switch.
const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "public", "account-session.js"), "utf8");

let w: any;
let events: Array<{ from: string | null; to: string | null }>;

beforeEach(() => {
  events = [];
  w = {};
  const doc = {
    dispatchEvent: (e: any) => { events.push(e.detail); return true; },
  };
  class FakeCustomEvent { constructor(public type: string, public init: { detail: any }) {} get detail() { return this.init.detail; } }
  new Function("window", "document", "CustomEvent", source)(w, doc, FakeCustomEvent);
});

describe("account-session", () => {
  it("keeps a separate chat (and everything else) per account", () => {
    w._ip.setActiveAccount("im_a");
    w._ip.session().chat.history.push({ role: "user", content: "hello from A" });
    w._ip.session().chat.sessionId = "sess-a";
    w._ip.session().selection = ["m1"];

    w._ip.setActiveAccount("im_b");
    expect(w._ip.session().chat.history).toEqual([]);
    expect(w._ip.session().chat.sessionId).toBeNull();
    expect(w._ip.session().selection).toEqual([]);

    w._ip.setActiveAccount("im_a");
    expect(w._ip.session().chat.history).toEqual([{ role: "user", content: "hello from A" }]);
    expect(w._ip.session().chat.sessionId).toBe("sess-a");
    expect(w._ip.session().selection).toEqual(["m1"]);
  });

  it("an explicit id reads that account's state without making it active", () => {
    w._ip.setActiveAccount("im_a");
    w._ip.session("im_b").view = "timeline";
    expect(w._ip.activeAccountId).toBe("im_a");
    expect(w._ip.session("im_b").view).toBe("timeline");
    expect(w._ip.session().view).toBeNull();
  });

  it("announces a switch once, with where from and where to — and nothing when the account did not change", () => {
    w._ip.setActiveAccount("im_a");
    w._ip.setActiveAccount("im_a");
    w._ip.setActiveAccount("im_b");
    expect(events).toEqual([{ from: null, to: "im_a" }, { from: "im_a", to: "im_b" }]);
  });

  it("forgetSession drops an account's state", () => {
    w._ip.setActiveAccount("im_a");
    w._ip.session().chat.history.push({ role: "user", content: "x" });
    w._ip.forgetSession("im_a");
    expect(w._ip.session().chat.history).toEqual([]);
  });
});
