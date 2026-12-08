import { test, expect } from "bun:test";
import { BUILTIN_PROFILES } from "../builtins";
import { resolveProfile, toMatchRules } from "../resolve";
import { matchLine } from "../match";

const rules = toMatchRules(resolveProfile("common", BUILTIN_PROFILES, new Set()));

/** [matched text, rule id without the "common/" prefix] */
function tokens(line: string): Array<[string, string]> {
  return matchLine(line, rules).map((s) => [
    line.slice(s.start, s.end),
    s.ruleId.replace(/^common\//, ""),
  ]);
}

const cases: Array<[string, Array<[string, string]>]> = [
  ["Dec  8 12:34:56 srv sshd[1]: session opened", []],
  ["uptime 00:14:02, 12:34:56.789", []],
  ["use std::vec::add; a:b:c", []],
  ["999.999.1.1 256.1.1.1 1.2.3.4.5 v1.2.3", []],
  [
    "addr 10.0.0.1/24 via 192.168.1.1:8080",
    [
      ["10.0.0.1/24", "ipv4"],
      ["192.168.1.1:8080", "ipv4"],
    ],
  ],
  [
    "fe80::1 ::1 2001:db8::8a2e:370:7334 2001:db8::/32",
    [
      ["fe80::1", "ipv6"],
      ["::1", "ipv6"],
      ["2001:db8::8a2e:370:7334", "ipv6"],
      ["2001:db8::/32", "ipv6"],
    ],
  ],
  [
    "00:1a:2b:3c:4d:5e 00-1A-2B-3C-4D-5E 001a.2b3c.4d5e",
    [
      ["00:1a:2b:3c:4d:5e", "mac"],
      ["00-1A-2B-3C-4D-5E", "mac"],
      ["001a.2b3c.4d5e", "mac"],
    ],
  ],
  [
    "3 errors, 2 warnings: build FAILED (timed out)",
    [
      ["errors", "error"],
      ["warnings", "warning"],
      ["FAILED", "error"],
      ["timed out", "error"],
    ],
  ],
  [
    "Connection refused / Permission denied / host unreachable",
    [
      ["refused", "error"],
      ["denied", "error"],
      ["unreachable", "error"],
    ],
  ],
  [
    "fatal: critical failure",
    [
      ["fatal", "error"],
      ["critical", "error"],
      ["failure", "error"],
    ],
  ],
  [
    "deprecated option, caution",
    [
      ["deprecated", "warning"],
      ["caution", "warning"],
    ],
  ],
  [
    "OK: tests passed, done, Completed successfully",
    [
      ["OK", "success"],
      ["passed", "success"],
      ["done", "success"],
      ["Completed", "success"],
      ["successfully", "success"],
    ],
  ],
  [
    "INFO notice: listening, started",
    [
      ["INFO", "info"],
      ["notice", "info"],
      ["listening", "info"],
      ["started", "info"],
    ],
  ],
  [
    "DEBUG trace",
    [
      ["DEBUG", "debug"],
      ["trace", "debug"],
    ],
  ],
  ["errorless terror okay", []],
];

for (const [line, expected] of cases) {
  test(`common: ${line}`, () => {
    expect(tokens(line)).toEqual(expected);
  });
}

test("common profile ids and priorities", () => {
  const byId = Object.fromEntries(rules.map((r) => [r.id, r.priority]));
  expect(byId).toEqual({
    "common/mac": 70,
    "common/ipv4": 60,
    "common/ipv6": 60,
    "common/error": 50,
    "common/warning": 40,
    "common/success": 30,
    "common/info": 20,
    "common/debug": 10,
  });
});

test("no common rule underlines its match", () => {
  const resolved = resolveProfile("common", BUILTIN_PROFILES, new Set());
  expect(resolved.filter((r) => r.underline).map((r) => r.id)).toEqual([]);
});

test("every common rule has examples, each matched in full by that rule alone", () => {
  for (const rule of rules) {
    const def = resolveProfile("common", BUILTIN_PROFILES, new Set()).find(
      (r) => r.qualifiedId === rule.id
    )!;
    expect(def.examples?.length ?? 0).toBeGreaterThan(0);
    for (const example of def.examples ?? []) {
      expect([rule.id, example, matchLine(example, [rule])]).toEqual([
        rule.id,
        example,
        [{ start: 0, end: example.length, ruleId: rule.id }],
      ]);
    }
  }
});
