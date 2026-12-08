// Built-in highlight profiles, shipped as JSON in the user-facing format.
import { parseProfileFile } from "./schema";
import type { ProfileDef } from "./types";
import common from "./profiles/common.json";

function load(files: unknown[]): Map<string, ProfileDef> {
  const map = new Map<string, ProfileDef>();
  for (const file of files) {
    const res = parseProfileFile(file);
    if (!res.ok) {
      throw new Error(`Invalid built-in highlight profile: ${res.error.message}`);
    }
    for (const profile of res.file.profiles) map.set(profile.id, profile);
  }
  return map;
}

export const BUILTIN_PROFILES: ReadonlyMap<string, ProfileDef> = load([common]);

export const DEFAULT_PROFILE_ID = "common";
