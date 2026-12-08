// Built-in highlight profiles, shipped as JSON in the user-facing format.
import { parseProfileFile } from "./schema";
import type { ProfileDef } from "./types";
import common from "./profiles/common.json";

/**
 * Validates profile files. An invalid file (for example a regex feature the
 * WebView does not support) is skipped and reported instead of throwing,
 * because this module is imported at app start and a throw would blank
 * the whole window.
 */
export function loadProfiles(files: unknown[]): {
  profiles: Map<string, ProfileDef>;
  errors: string[];
} {
  const profiles = new Map<string, ProfileDef>();
  const errors: string[] = [];
  for (const file of files) {
    const res = parseProfileFile(file);
    if (!res.ok) {
      errors.push(res.error.message);
      continue;
    }
    for (const profile of res.file.profiles) profiles.set(profile.id, profile);
  }
  return { profiles, errors };
}

const loaded = loadProfiles([common]);
for (const error of loaded.errors) {
  console.error(`[highlight] built-in profile skipped: ${error}`);
}

export const BUILTIN_PROFILES: ReadonlyMap<string, ProfileDef> = loaded.profiles;
export const BUILTIN_PROFILE_ERRORS: readonly string[] = loaded.errors;

export const DEFAULT_PROFILE_ID = "common";
