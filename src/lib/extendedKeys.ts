/**
 * Minimal extended-keyboard shim for xterm.js 6.0.0.
 *
 * xterm 6.0.0 has no support for the kitty keyboard protocol or xterm's
 * modifyOtherKeys, so full-screen TUIs (OpenCode, etc.) that negotiate those
 * protocols never see Shift+Enter / Ctrl+Enter / Alt+Enter as anything other
 * than a plain Enter (`\r`). This module hooks the parser to track what the
 * remote app asks for, answers its kitty capability query, and encodes
 * Enter-with-modifiers on the client side.
 *
 * The normal and alternate screens each keep their own flag stack, mirroring
 * the kitty spec.
 *
 * Scope is deliberately narrow: only Enter key combinations are encoded. Other
 * keys are left to xterm's legacy encoding so shells and apps that never ask
 * for extended keys are unaffected.
 */

export interface ExtendedKeyState {
  /** Pushed kitty keyboard flag sets for the normal screen. */
  main: number[];
  /** Pushed kitty keyboard flag sets for the alternate screen. */
  alt: number[];
  /** modifyOtherKeys active (any mode >= 1). */
  modifyOtherKeys: boolean;
  /** Whether the alternate buffer is active right now. */
  alternate: boolean;
}

export interface KeyEventLike {
  type: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}

const MAX_STACK = 16;
const KITTY_DISAMBIGUATE = 0x01;
const KITTY_REPORT_EVENT_TYPES = 0x02;

const ENTER_CODE = 13;

export function createExtendedKeyState(): ExtendedKeyState {
  return {
    main: [],
    alt: [],
    modifyOtherKeys: false,
    alternate: false,
  };
}

/** Back to "nothing negotiated": full terminal reset, or a new connection. */
export function resetExtendedKeyState(state: ExtendedKeyState): void {
  Object.assign(state, createExtendedKeyState());
}

function activeStack(state: ExtendedKeyState): number[] {
  return state.alternate ? state.alt : state.main;
}

export function pushKittyFlags(state: ExtendedKeyState, flags: number): void {
  const stack = activeStack(state);
  stack.push(flags >>> 0);
  if (stack.length > MAX_STACK) stack.shift();
}

export function popKittyFlags(state: ExtendedKeyState): void {
  activeStack(state).pop();
}

export function topKittyFlags(state: ExtendedKeyState): number {
  const stack = activeStack(state);
  return stack.length ? stack[stack.length - 1] : 0;
}

export function setAlternate(state: ExtendedKeyState, alternate: boolean): void {
  state.alternate = alternate;
}

export function setModifyOtherKeys(state: ExtendedKeyState, mode: number): void {
  state.modifyOtherKeys = mode >= 1;
}

/**
 * Builds the CSI-u (kitty) sequence for a key event. `eventType` is 1 (press),
 * 2 (repeat) or 3 (release) and is only emitted when the app enabled
 * REPORT_EVENT_TYPES (flag 2).
 */
export function encodeKittyKey(
  codepoint: number,
  modifiers: number,
  flags: number,
  eventType: 1 | 2 | 3 = 1
): string {
  const hasEventTypes = (flags & KITTY_REPORT_EVENT_TYPES) !== 0;
  const encodedEvent = hasEventTypes && eventType !== 1 ? `:${eventType}` : "";
  return `\x1b[${codepoint};${modifiers}${encodedEvent}u`;
}

/** Builds an xterm modifyOtherKeys sequence (`CSI 27 ; mods ; code ~`). */
export function encodeModifyOtherKeys(codepoint: number, modifiers: number): string {
  return `\x1b[27;${modifiers};${codepoint}~`;
}

function modifierParam(event: KeyEventLike): number {
  return (
    1 +
    (event.shiftKey ? 1 : 0) +
    (event.altKey ? 2 : 0) +
    (event.ctrlKey ? 4 : 0) +
    (event.metaKey ? 8 : 0)
  );
}

/**
 * Returns the escape sequence to send for a keydown event when the remote app
 * negotiated an extended keyboard protocol, or null to let xterm handle the
 * key with its legacy encoding (including plain Enter).
 */
export function encodeExtendedKey(
  event: KeyEventLike,
  state: ExtendedKeyState
): string | null {
  if (event.type !== "keydown" || event.isComposing) return null;
  if (event.key !== "Enter") return null;

  const mods = modifierParam(event);
  if (mods === 1) return null;

  const flags = topKittyFlags(state);
  if (flags & KITTY_DISAMBIGUATE) {
    const eventType = event.repeat ? 2 : 1;
    return encodeKittyKey(ENTER_CODE, mods, flags, eventType);
  }
  if (state.modifyOtherKeys) {
    return encodeModifyOtherKeys(ENTER_CODE, mods);
  }
  return null;
}

/**
 * Builds the reply to a kitty keyboard capability query (`CSI ? u`): the
 * terminal reports the flag set currently active on its stack.
 */
export function kittyQueryResponse(state: ExtendedKeyState): string {
  return `\x1b[?${topKittyFlags(state)}u`;
}

export type CsiSequence =
  | { kind: "push-kitty"; flags: number }
  | { kind: "pop-kitty" }
  | { kind: "query-kitty" }
  | { kind: "modify-other-keys"; mode: number }
  | { kind: "alt-buffer"; alternate: boolean };

/**
 * Applies a parsed CSI sequence to the extended-key state. Returns the
 * response string to write back to the application, if any (currently only
 * the kitty `CSI ? u` query).
 */
export function applyCsiSequence(
  state: ExtendedKeyState,
  seq: CsiSequence
): string | null {
  switch (seq.kind) {
    case "push-kitty":
      pushKittyFlags(state, seq.flags);
      return null;
    case "pop-kitty":
      popKittyFlags(state);
      return null;
    case "query-kitty":
      return kittyQueryResponse(state);
    case "modify-other-keys":
      setModifyOtherKeys(state, seq.mode);
      return null;
    case "alt-buffer":
      setAlternate(state, seq.alternate);
      return null;
  }
}

interface CsiHandlerLike {
  prefix?: string;
  final: string;
}

type CsiCallback = (
  params: (number | number[])[]
) => boolean | Promise<boolean>;

interface ParserLike {
  registerCsiHandler: (
    id: CsiHandlerLike,
    callback: CsiCallback
  ) => { dispose: () => void };
  registerEscHandler: (
    id: CsiHandlerLike,
    callback: () => boolean | Promise<boolean>
  ) => { dispose: () => void };
}

export interface TerminalParserHost {
  parser: ParserLike;
}

function numericParams(params: (number | number[])[]): number[] {
  return params.filter((p): p is number => typeof p === "number");
}

/**
 * Installs the parser hooks that track extended-keyboard negotiation on a
 * terminal. `reply` must write to this terminal's own session only: query
 * answers are not keystrokes and must not be broadcast to other panes.
 * Returns disposables for cleanup.
 */
export function registerExtendedKeyHandlers(
  term: TerminalParserHost,
  state: ExtendedKeyState,
  reply: (data: string) => void
): Array<{ dispose: () => void }> {
  const disposables: Array<{ dispose: () => void }> = [];

  // Kitty push flags: CSI > flags u
  disposables.push(
    term.parser.registerCsiHandler({ prefix: ">", final: "u" }, (params) => {
      const flags = typeof params[0] === "number" ? params[0] : 1;
      applyCsiSequence(state, { kind: "push-kitty", flags });
      return true;
    })
  );

  // Kitty pop flags: CSI < u
  disposables.push(
    term.parser.registerCsiHandler({ prefix: "<", final: "u" }, () => {
      applyCsiSequence(state, { kind: "pop-kitty" });
      return true;
    })
  );

  // Kitty capability query: CSI ? u — answer with the active flags.
  disposables.push(
    term.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
      const response = applyCsiSequence(state, { kind: "query-kitty" });
      if (response) reply(response);
      return true;
    })
  );

  // xterm modifyOtherKeys: CSI > 4 ; mode m — mode 0 resets, >= 1 enables.
  disposables.push(
    term.parser.registerCsiHandler({ prefix: ">", final: "m" }, (params) => {
      if (typeof params[0] !== "number" || params[0] !== 4) return false;
      const mode = typeof params[1] === "number" ? params[1] : 0;
      applyCsiSequence(state, { kind: "modify-other-keys", mode });
      return true;
    })
  );

  // Alternate screen switch (DECSET/DECRST 1049, and the legacy 47 form)
  // keeps its own stack. Returning false lets xterm apply the sequence too.
  const trackAltBuffer = (params: (number | number[])[]): boolean => {
    if (numericParams(params).some((p) => p === 1049 || p === 47)) {
      applyCsiSequence(state, { kind: "alt-buffer", alternate: true });
    }
    return false;
  };
  const trackNormalBuffer = (params: (number | number[])[]): boolean => {
    if (numericParams(params).some((p) => p === 1049 || p === 47)) {
      applyCsiSequence(state, { kind: "alt-buffer", alternate: false });
    }
    return false;
  };
  disposables.push(
    term.parser.registerCsiHandler({ prefix: "?", final: "h" }, trackAltBuffer)
  );
  disposables.push(
    term.parser.registerCsiHandler({ prefix: "?", final: "l" }, trackNormalBuffer)
  );

  // Full reset (RIS, what `reset` sends): recovers from an app that crashed
  // without popping its flags. Returning false lets xterm reset itself too.
  disposables.push(
    term.parser.registerEscHandler({ final: "c" }, () => {
      resetExtendedKeyState(state);
      return false;
    })
  );

  return disposables;
}
