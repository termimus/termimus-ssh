import { test, expect } from "bun:test";
import { join } from "node:path";

// Emulates an older macOS WebView (Safari < 15) in a separate process: its
// RegExp rejects lookbehind and the `d` flag, as WKWebView on macOS 10.13–10.14
// does. The built-in profile must still load in full and highlight.
const script = (dir: string) => `
const Native = RegExp;
function Legacy(source, flags) {
  const s = source instanceof Native ? source.source : String(source);
  if (/\\(\\?<[=!]/.test(s)) throw new SyntaxError("Invalid regular expression: invalid group specifier name");
  if (flags && flags.includes("d")) throw new SyntaxError("Invalid regular expression flags");
  return new Native(source, flags);
}
Legacy.prototype = Native.prototype;
globalThis.RegExp = Legacy;

let emulated = false;
try { new RegExp("(?<!a)b"); } catch { emulated = true; }

const { BUILTIN_PROFILES, BUILTIN_PROFILE_ERRORS } = await import(${JSON.stringify(join(dir, "builtins.ts"))});
const { resolveProfile, toMatchRules } = await import(${JSON.stringify(join(dir, "resolve.ts"))});
const { matchLine, SUPPORTS_INDICES } = await import(${JSON.stringify(join(dir, "match.ts"))});
const rules = toMatchRules(resolveProfile("common", BUILTIN_PROFILES, new Set()));
const line = "x10.0.0.1 10.0.0.1 00:1a:2b:3c:4d:5e fe80::1 error";
const tokens = matchLine(line, rules).map((s) => line.slice(s.start, s.end));
console.log(JSON.stringify({ emulated, indices: SUPPORTS_INDICES, errors: BUILTIN_PROFILE_ERRORS, ruleCount: rules.length, tokens }));
`;

test("built-in profile loads and highlights on a WebView without lookbehind or the d flag", () => {
  const proc = Bun.spawnSync([process.execPath, "-e", script(import.meta.dir)], {
    stderr: "pipe",
  });
  expect(proc.stderr.toString()).toBe("");
  const out = JSON.parse(proc.stdout.toString());
  expect(out.emulated).toBe(true);
  expect(out.indices).toBe(false);
  expect(out.errors).toEqual([]);
  expect(out.ruleCount).toBe(8);
  expect(out.tokens).toEqual(["10.0.0.1", "00:1a:2b:3c:4d:5e", "fe80::1", "error"]);
});
