import { test, expect } from "bun:test";
import {
  BUILTIN_FILES,
  BUILTIN_PROFILE_ERRORS,
  BUILTIN_PROFILES,
  loadProfiles,
} from "./builtins";
import type { ProfileFile } from "./types";

const good = {
  format: "termimus-highlight",
  version: 1,
  profiles: [{ id: "good", name: "Good", rules: [{ id: "r", pattern: "x", color: "error" }] }],
};
const bad = {
  format: "termimus-highlight",
  version: 1,
  // e.g. a regex feature the WebView does not support
  profiles: [{ id: "bad", name: "Bad", rules: [{ id: "r", pattern: "(", color: "error" }] }],
};

const broken = { format: "other" };

test("an invalid built-in file is skipped and reported, not thrown", () => {
  const { profiles, errors } = loadProfiles([good, broken]);
  expect([...profiles.keys()]).toEqual(["good"]);
  expect(errors).toHaveLength(1);
});

test("a rule that does not compile drops only that rule, and is reported", () => {
  const mixed = {
    ...bad,
    profiles: [
      {
        ...bad.profiles[0],
        rules: [...bad.profiles[0].rules, { id: "fine", pattern: "y", color: "error" }],
      },
    ],
  };
  const { profiles, errors, skippedRules } = loadProfiles([mixed]);
  expect(profiles.get("bad")?.rules.map((r) => r.id)).toEqual(["fine"]);
  expect(skippedRules).toEqual(["bad/r"]);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("bad/r");
});

test("shipped built-in profiles are all valid", () => {
  expect(BUILTIN_PROFILE_ERRORS).toEqual([]);
  expect(BUILTIN_PROFILES.has("common")).toBe(true);
});

// Bun and current WebKitGTK support every modern regex feature, so a rule
// that breaks on an older macOS WebView would still pass the tests above.
// Tauri v2 runs on macOS 10.13+, whose WebView can be as old as Safari 13:
// lookbehind needs Safari 16.4 and the `d` flag (needed to colour a capture
// group) needs Safari 15.
test("built-in rules avoid regex features older macOS WebViews lack", () => {
  const problems: string[] = [];
  for (const file of BUILTIN_FILES as ProfileFile[]) {
    for (const profile of file.profiles) {
      for (const rule of profile.rules) {
        const id = `${profile.id}/${rule.id}`;
        for (const source of [rule.pattern, rule.notPrecededBy]) {
          if (source && /\(\?<[=!]/.test(source)) problems.push(`${id}: lookbehind`);
        }
        if (rule.group) problems.push(`${id}: capture group colouring`);
      }
    }
  }
  expect(problems).toEqual([]);
});
