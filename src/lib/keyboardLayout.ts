/**
 * Ctrl shortcuts on non-Latin keyboard layouts.
 *
 * On layouts such as Russian, `event.key` for Ctrl+C is "с" (Cyrillic), so
 * comparing it with a Latin letter never matches. These helpers fall back to
 * the physical key (`event.code`) in that case only: Latin layouts, including
 * AZERTY and Dvorak, keep using the letter the layout produces.
 */

export interface LayoutKeyEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

/** Latin letter of the physical key when Ctrl is held on a non-Latin layout. */
function physicalLetter(event: LayoutKeyEvent): string | null {
  // Ctrl+Alt is how Windows reports AltGr, which types characters such as "ć".
  if (!event.ctrlKey || event.altKey || event.isComposing) return null;
  // Named keys ("Enter", "Dead", "Unidentified") are longer than one character.
  if (event.key.length !== 1 || event.key.charCodeAt(0) < 0x80) return null;
  return /^Key([A-Z])$/.exec(event.code)?.[1].toLowerCase() ?? null;
}

/** Lowercase key to compare with a shortcut letter, independent of the layout. */
export function shortcutKey(event: LayoutKeyEvent): string {
  return physicalLetter(event) ?? event.key.toLowerCase();
}

/** Control byte for Ctrl+letter on a non-Latin layout, otherwise null. */
export function nonLatinControlByte(event: LayoutKeyEvent): string | null {
  if (event.shiftKey || event.metaKey) return null;
  const letter = physicalLetter(event);
  return letter && String.fromCharCode(letter.charCodeAt(0) & 0x1f);
}
