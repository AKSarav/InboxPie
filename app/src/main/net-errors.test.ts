import { describe, it, expect } from "vitest";
import { networkErrorText } from "./net-errors";

describe("errors nothing caught", () => {
  it("turns a dropped network into the calm in-app line, whatever form it arrives in", () => {
    expect(networkErrorText(Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" }))).toMatch(/Lost the connection/);
    expect(networkErrorText(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }))).toMatch(/Lost the connection/);
    expect(networkErrorText(new Error("socket hang up"))).toMatch(/Lost the connection/);
  });
  it("leaves other errors for the generic note", () => {
    expect(networkErrorText(new TypeError("Cannot read properties of undefined"))).toBeNull();
    expect(networkErrorText(null)).toBeNull();
  });
});
