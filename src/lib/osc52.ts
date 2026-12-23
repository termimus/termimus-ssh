/**
 * OSC 52 clipboard-write support.
 *
 * Remote applications (tmux, vim, OpenCode, …) write to the local clipboard by
 * emitting `ESC ] 52 ; <selection> ; <base64> BEL/ST`. xterm.js 6.0.0 has no
 * built-in OSC 52 handler (the optional addon is not installed here), so the
 * terminal registers its own parser hook using the helpers below.
 */

/** Maximum accepted clipboard payload after base64 decoding (~1 MB). */
export const MAX_OSC52_BYTES = 1024 * 1024;

export interface DecodedOsc52 {
  /** Whether the payload cleared the clipboard (empty base64 field). */
  clear: boolean;
  text: string;
}

export type Osc52Result =
  | { ok: true; value: DecodedOsc52 }
  | { ok: false; reason: "malformed" | "too-large" | "bad-base64" };

function base64ToBytes(b64: string): Uint8Array | null {
  let normalized = b64.replace(/\s+/g, "");
  // URL-safe alphabet, in case a program sends it.
  normalized = normalized.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  if (pad === 1) return null;
  if (pad !== 0) normalized += "=".repeat(4 - pad);

  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8").decode(bytes);
  }
  // Fallback for environments without TextDecoder.
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/**
 * Parses the OSC 52 payload (`<selection>;<base64>`).
 *
 * Selection `c` (clipboard) and `p` (primary) both land on the single system
 * clipboard on desktop; other selectors (`s0`–`s7`, `0`–`7`) are ignored.
 */
export function decodeOsc52(data: string): Osc52Result {
  const sep = data.indexOf(";");
  if (sep < 0) return { ok: false, reason: "malformed" };

  const selection = data.slice(0, sep);
  const payload = data.slice(sep + 1);

  if (selection !== "" && selection !== "c" && selection !== "p") {
    return { ok: false, reason: "malformed" };
  }

  if (payload === "") return { ok: true, value: { clear: true, text: "" } };

  // Reject obviously oversized payloads before decoding.
  if (payload.length > Math.ceil((MAX_OSC52_BYTES * 4) / 3) + 4) {
    return { ok: false, reason: "too-large" };
  }

  let bytes: Uint8Array | null;
  try {
    bytes = base64ToBytes(payload);
  } catch {
    return { ok: false, reason: "bad-base64" };
  }
  if (!bytes) return { ok: false, reason: "bad-base64" };
  if (bytes.length > MAX_OSC52_BYTES) return { ok: false, reason: "too-large" };

  return { ok: true, value: { clear: false, text: decodeUtf8(bytes) } };
}
