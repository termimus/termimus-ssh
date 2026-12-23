import { test, expect } from "bun:test";
import { nonLatinControlByte, shortcutKey } from "./keyboardLayout";

const ctrl = (key: string, code: string, mods = {}) => ({
  key,
  code,
  ctrlKey: true,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

test("Ctrl+letter on a Russian layout sends the byte of the physical key", () => {
  expect(nonLatinControlByte(ctrl("с", "KeyC"))).toBe("\x03");
  expect(nonLatinControlByte(ctrl("в", "KeyD"))).toBe("\x04");
  expect(nonLatinControlByte(ctrl("я", "KeyZ"))).toBe("\x1a");
});

test("app shortcuts match on a Russian layout, with and without Shift", () => {
  expect(shortcutKey(ctrl("м", "KeyV"))).toBe("v");
  expect(shortcutKey(ctrl("С", "KeyC", { shiftKey: true }))).toBe("c");
  expect(nonLatinControlByte(ctrl("С", "KeyC", { shiftKey: true }))).toBeNull();
});

test("Latin layouts keep the letter the layout produces", () => {
  // AZERTY: the key at the QWERTY "Q" position types "a".
  expect(shortcutKey(ctrl("a", "KeyQ"))).toBe("a");
  expect(nonLatinControlByte(ctrl("a", "KeyQ"))).toBeNull();
});

test("text input and named keys are left alone", () => {
  // Windows reports AltGr as Ctrl+Alt; on a Polish layout AltGr+C types "ć".
  expect(shortcutKey(ctrl("ć", "KeyC", { altKey: true }))).toBe("ć");
  expect(nonLatinControlByte(ctrl("ć", "KeyC", { altKey: true }))).toBeNull();
  expect(nonLatinControlByte(ctrl("с", "KeyC", { ctrlKey: false }))).toBeNull();
  expect(nonLatinControlByte(ctrl("Unidentified", "KeyC"))).toBeNull();
  expect(nonLatinControlByte(ctrl("с", "KeyC", { isComposing: true }))).toBeNull();
});
