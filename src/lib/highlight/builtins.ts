// Built-in highlight profiles, shipped as JSON in the user-facing format.
import { parseProfileFile } from "./schema";
import type { ProfileDef, ProfileFile } from "./types";
import common from "./profiles/common.json";

/**
 * Validates profile files. An invalid file is skipped, and a rule whose
 * pattern this WebView cannot compile is dropped on its own; both are
 * reported instead of throwing, because this module is imported at app
 * start and a throw would blank the whole window.
 */
export function loadProfiles(files: unknown[]): {
  profiles: Map<string, ProfileDef>;
  errors: string[];
  /** Qualified ids (`profile/rule`) of rules dropped because they did not compile. */
  skippedRules: string[];
} {
  const profiles = new Map<string, ProfileDef>();
  const errors: string[] = [];
  const skippedRules: string[] = [];
  for (const file of files) {
    const res = parseProfileFile(file);
    if (!res.ok) {
      errors.push(res.error.message);
      continue;
    }
    for (const skip of res.skipped) {
      const profile = (file as ProfileFile).profiles[skip.profileIndex ?? 0];
      const rule = profile.rules[skip.ruleIndex ?? 0];
      skippedRules.push(`${profile.id}/${rule.id}`);
      errors.push(`${profile.id}/${rule.id}: ${skip.message}`);
    }
    for (const profile of res.file.profiles) profiles.set(profile.id, profile);
  }
  return { profiles, errors, skippedRules };
}

/** Shipped profile files, as written (before validation). */
export const BUILTIN_FILES: readonly unknown[] = [common];

const loaded = loadProfiles([...BUILTIN_FILES]);
for (const error of loaded.errors) {
  console.error(`[highlight] built-in profile or rule skipped: ${error}`);
}

export const BUILTIN_PROFILES: ReadonlyMap<string, ProfileDef> = loaded.profiles;
export const BUILTIN_PROFILE_ERRORS: readonly string[] = loaded.errors;
/** Built-in rules this WebView cannot run, shown as such in Settings. */
export const BUILTIN_SKIPPED_RULES: readonly string[] = loaded.skippedRules;

export const DEFAULT_PROFILE_ID = "common";
