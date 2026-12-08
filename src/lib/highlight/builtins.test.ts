import { test, expect } from "bun:test";
import { BUILTIN_PROFILE_ERRORS, BUILTIN_PROFILES, loadProfiles } from "./builtins";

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

test("an invalid built-in file is skipped and reported, not thrown", () => {
  const { profiles, errors } = loadProfiles([good, bad]);
  expect([...profiles.keys()]).toEqual(["good"]);
  expect(errors).toHaveLength(1);
});

test("shipped built-in profiles are all valid", () => {
  expect(BUILTIN_PROFILE_ERRORS).toEqual([]);
  expect(BUILTIN_PROFILES.has("common")).toBe(true);
});
