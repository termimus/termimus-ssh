import { test, expect } from "bun:test";
import { decodeOsc52, MAX_OSC52_BYTES } from "./osc52";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

test("decodes clipboard writes, including UTF-8", () => {
  for (const selection of ["c", "p", ""]) {
    expect(decodeOsc52(`${selection};${b64("héllo ⚡")}`)).toEqual({
      ok: true,
      value: { clear: false, text: "héllo ⚡" },
    });
  }
});

test("never treats a clipboard read query as text", () => {
  expect(decodeOsc52("c;?").ok).toBe(false);
});

test("rejects malformed and oversized payloads", () => {
  expect(decodeOsc52("no-separator").ok).toBe(false);
  expect(decodeOsc52(`s0;${b64("x")}`).ok).toBe(false);
  expect(decodeOsc52("c;!!!!").ok).toBe(false);
  expect(decodeOsc52(`c;${b64("a".repeat(MAX_OSC52_BYTES + 1))}`)).toEqual({
    ok: false,
    reason: "too-large",
  });
});
