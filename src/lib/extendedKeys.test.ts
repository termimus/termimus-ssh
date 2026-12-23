import { test, expect } from "bun:test";
import {
  createExtendedKeyState,
  encodeExtendedKey,
  registerExtendedKeyHandlers,
} from "./extendedKeys";

const enter = (mods: { shiftKey?: boolean; ctrlKey?: boolean } = {}) => ({
  type: "keydown",
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

/** Registers the hooks on a fake parser and lets tests feed it sequences. */
function setup() {
  const state = createExtendedKeyState();
  const replies: string[] = [];
  const handlers = new Map<string, (params: number[]) => unknown>();
  registerExtendedKeyHandlers(
    {
      parser: {
        registerCsiHandler: (id, cb) => {
          handlers.set(`CSI ${id.prefix ?? ""}${id.final}`, cb);
          return { dispose() {} };
        },
        registerEscHandler: (id, cb) => {
          handlers.set(`ESC ${id.final}`, cb);
          return { dispose() {} };
        },
      },
    },
    state,
    (data) => replies.push(data)
  );
  const feed = (seq: string, ...params: number[]) => handlers.get(seq)!(params);
  return { state, replies, feed };
}

test("keys keep their legacy encoding until an app negotiates", () => {
  const { state } = setup();
  expect(encodeExtendedKey(enter({ shiftKey: true }), state)).toBeNull();
});

test("kitty and modifyOtherKeys encode modified Enter, never plain Enter", () => {
  const { state, feed } = setup();
  feed("CSI >m", 4, 2);
  expect(encodeExtendedKey(enter({ shiftKey: true }), state)).toBe("\x1b[27;2;13~");
  feed("CSI >u", 1);
  expect(encodeExtendedKey(enter({ shiftKey: true }), state)).toBe("\x1b[13;2u");
  expect(encodeExtendedKey(enter({ ctrlKey: true }), state)).toBe("\x1b[13;5u");
  expect(encodeExtendedKey(enter(), state)).toBeNull();
});

test("the kitty query is answered once, through reply", () => {
  const { replies, feed } = setup();
  feed("CSI >u", 5);
  feed("CSI ?u");
  expect(replies).toEqual(["\x1b[?5u"]);
});

test("the alternate screen has its own flags", () => {
  const { state, feed } = setup();
  feed("CSI ?h", 1049);
  feed("CSI >u", 1);
  feed("CSI ?l", 1049);
  expect(encodeExtendedKey(enter({ shiftKey: true }), state)).toBeNull();
});

test("a full terminal reset clears what a crashed app left behind", () => {
  const { state, feed } = setup();
  feed("CSI >u", 1);
  feed("CSI >m", 4, 2);
  // false: xterm must still run its own reset
  expect(feed("ESC c")).toBe(false);
  expect(encodeExtendedKey(enter({ shiftKey: true }), state)).toBeNull();
});
