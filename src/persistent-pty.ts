import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { spawn as spawnPty, type IPty } from "@lydell/node-pty";
import { selectDefaultShell } from "./pty.ts";
import { HttpError, errorMessage } from "./util.ts";

// ---------------------------------------------------------------------------
// Public wire types (PersistentPty.*)
// ---------------------------------------------------------------------------

export type PersistentPtyStatus = "running" | "exited";

export interface PersistentPtyInfo {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  status: PersistentPtyStatus;
  pid: number;
  exitCode?: number;
  sessionID: string;
  userTitle: string | null;
  foregroundProcess: string | null;
  size: { cols: number; rows: number };
  output: { head: number; tail: number };
}

export interface PersistentPtyCreateInput {
  command?: string;
  args?: string[];
  cwd?: string;
  title?: string;
  env?: Record<string, string>;
  size?: { cols: number; rows: number };
}

export interface PersistentPtyUpdateInput {
  attachmentID?: string;
  size?: { cols: number; rows: number };
  title?: string | null;
}

export interface PersistentPtyReplay {
  requestedOffset: number;
  availableOffset: number;
  endOffset: number;
  truncated: boolean;
  data: Buffer;
}

export interface PersistentPtyReadResult {
  ptyID: string;
  title: string;
  cwd: string;
  foregroundProcess: string | null;
  screen: {
    text: string;
    cols: number;
    rows: number;
    cursor: { x: number; y: number };
  };
}

export interface PersistentPtySnapshot {
  info: PersistentPtyInfo;
  text: string;
  checkpoint: Buffer;
  cursor: { x: number; y: number };
}

export type PersistentPtyStreamEvent =
  | { type: "output"; data: Buffer }
  | { type: "resized"; cols: number; rows: number; generation: number; checkpoint: Buffer }
  | { type: "exited"; exitCode: number | null; finalOffset: number }
  | { type: "controller_changed"; attachmentID: string | null; generation: number }
  | { type: "title_changed"; title: string }
  | { type: "foreground_process_changed"; process: string | null };

export interface PersistentPtyAttachment {
  info: PersistentPtyInfo;
  role: "controller" | "observer";
  generation: number;
  replay: PersistentPtyReplay;
  activate: () => void;
  detach: () => void;
}

export type PersistentPtyEventSink = (
  type: "persistent-pty.added" | "persistent-pty.updated" | "persistent-pty.removed",
  data: Record<string, unknown>,
  directory: string,
) => void;

// ---------------------------------------------------------------------------
// Small VT screen emulator
// ---------------------------------------------------------------------------

interface ScreenRow {
  cells: string[];
  wrapped: boolean;
}

interface CursorSave {
  x: number;
  y: number;
}

interface ScreenState {
  grid: ScreenRow[];
  history: ScreenRow[];
  cursorX: number;
  cursorY: number;
  savedCursor: CursorSave | null;
  scrollTop: number;
  scrollBottom: number;
  tabStops: Set<number>;
  wrapPending: boolean;
}

type ParserMode = "ground" | "escape" | "csi" | "osc" | "osc_esc" | "string" | "string_esc" | "charset";

const HISTORY_ROW_LIMIT = 20_000;
const MAX_OSC_LENGTH = 4096;

function charWidth(cp: number, ch: string): number {
  if (cp === 0 || cp === 0x7f) return 0;
  if (cp < 0x20) return 0;
  if (/\p{Mark}/u.test(ch)) return 0;
  if (
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    cp === 0x200d ||
    cp === 0x200b ||
    cp === 0x2060
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function blankRow(cols: number): ScreenRow {
  return { cells: Array.from({ length: cols }, () => " "), wrapped: false };
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function defaultTabStops(cols: number): Set<number> {
  const stops = new Set<number>();
  for (let x = 8; x < cols; x += 8) stops.add(x);
  return stops;
}

function createState(cols: number, rows: number): ScreenState {
  return {
    grid: Array.from({ length: rows }, () => blankRow(cols)),
    history: [],
    cursorX: 0,
    cursorY: 0,
    savedCursor: null,
    scrollTop: 0,
    scrollBottom: rows - 1,
    tabStops: defaultTabStops(cols),
    wrapPending: false,
  };
}

function rowText(row: ScreenRow): string {
  return row.cells.join("").replace(/ +$/u, "");
}

function reflowState(state: ScreenState, cols: number, rows: number, keepHistory: boolean): ScreenState {
  const projectedRows = [...state.history, ...state.grid];
  const cursorAbsOld = state.history.length + state.cursorY;
  let lastNonBlank = -1;
  for (let rowIndex = projectedRows.length - 1; rowIndex >= 0; rowIndex--) {
    if (rowText(projectedRows[rowIndex]!) !== "") {
      lastNonBlank = rowIndex;
      break;
    }
  }
  const contentEnd = Math.max(cursorAbsOld, lastNonBlank) + 1;
  const allRows = projectedRows.slice(0, contentEnd);
  const logicals: {
    cells: string[];
    starts: number[];
    rowIndices: number[];
  }[] = [];

  let i = 0;
  while (i < allRows.length) {
    const cells: string[] = [];
    const starts: number[] = [];
    const rowIndices: number[] = [];
    let row = allRows[i]!;
    rowIndices.push(i);
    starts.push(0);
    cells.push(...row.cells);
    while (row.wrapped && i + 1 < allRows.length) {
      i += 1;
      row = allRows[i]!;
      rowIndices.push(i);
      starts.push(cells.length);
      cells.push(...row.cells);
    }
    // Trim trailing blanks from the final row of a logical line; a soft-wrapped row is full.
    if (!row.wrapped) {
      while (cells.length > 0 && cells[cells.length - 1] === " ") cells.pop();
    }
    logicals.push({ cells, starts, rowIndices });
    i += 1;
  }

  // Locate the cursor's logical line and offset within it.
  let cursorLogical = 0;
  let cursorOffset = 0;
  for (let li = 0; li < logicals.length; li++) {
    const logical = logicals[li]!;
    const rowPos = logical.rowIndices.indexOf(cursorAbsOld);
    if (rowPos !== -1) {
      cursorLogical = li;
      cursorOffset = logical.starts[rowPos]! + state.cursorX;
      if (cursorOffset > logical.cells.length) {
        while (logical.cells.length < cursorOffset) logical.cells.push(" ");
      }
      break;
    }
    if (rowIndicesContains(logical.rowIndices, cursorAbsOld)) {
      cursorLogical = li;
      cursorOffset = logical.cells.length;
    }
  }

  const newRows: ScreenRow[] = [];
  let cursorAbsNew: number | undefined;
  for (let li = 0; li < logicals.length; li++) {
    const logical = logicals[li]!;
    const chunkRows: ScreenRow[] = [];
    if (logical.cells.length === 0) {
      chunkRows.push(blankRow(cols));
    } else {
      for (let start = 0; start < logical.cells.length; start += cols) {
        const chunk = logical.cells.slice(start, start + cols);
        const actualLength = chunk.length;
        while (chunk.length < cols) chunk.push(" ");
        chunkRows.push({ cells: chunk, wrapped: start + cols < logical.cells.length && actualLength === cols });
      }
    }
    const base = newRows.length;
    newRows.push(...chunkRows);
    if (li === cursorLogical) {
      const chunkIndex = clamp(Math.floor(cursorOffset / cols), 0, chunkRows.length - 1);
      cursorAbsNew = base + chunkIndex;
      state = { ...state, cursorX: clamp(cursorOffset - chunkIndex * cols, 0, cols - 1) };
    }
  }

  if (cursorAbsNew === undefined) {
    cursorAbsNew = newRows.length - 1;
    state = { ...state, cursorX: 0 };
  }

  const takeVisible = Math.min(rows, newRows.length);
  let grid = newRows.slice(newRows.length - takeVisible);
  let history = keepHistory ? newRows.slice(0, newRows.length - takeVisible) : [];
  if (keepHistory && history.length > HISTORY_ROW_LIMIT) {
    history = history.slice(history.length - HISTORY_ROW_LIMIT);
  }
  while (grid.length < rows) grid.push(blankRow(cols));
  if (grid.length > rows) grid = grid.slice(0, rows);
  const visibleStart = newRows.length - takeVisible;
  const cursorY = clamp((cursorAbsNew ?? newRows.length - 1) - visibleStart, 0, rows - 1);
  const cursorX = clamp(state.cursorX, 0, cols - 1);
  const tabStops = new Set<number>();
  for (const stop of state.tabStops) if (stop < cols) tabStops.add(stop);
  for (const stop of defaultTabStops(cols)) tabStops.add(stop);
  return {
    grid,
    history,
    cursorX,
    cursorY,
    savedCursor: state.savedCursor
      ? {
          x: clamp(state.savedCursor.x, 0, cols - 1),
          y: clamp(state.savedCursor.y, 0, rows - 1),
        }
      : null,
    scrollTop: 0,
    scrollBottom: rows - 1,
    tabStops,
    wrapPending: false,
  };
}

function rowIndicesContains(indices: number[], value: number): boolean {
  return indices.includes(value);
}

export class TerminalScreen {
  private cols: number;
  private rows: number;
  private state: ScreenState;
  private mainState: ScreenState | null = null;
  private altActive = false;
  private mode: ParserMode = "ground";
  private csi = "";
  private osc = "";
  private replies = "";
  private pendingTitle: { value: string } | null = null;

  constructor(cols = 80, rows = 24) {
    this.cols = Math.max(1, Math.trunc(cols));
    this.rows = Math.max(1, Math.trunc(rows));
    this.state = createState(this.cols, this.rows);
  }

  get size(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  cursor(): { x: number; y: number } {
    return { x: this.state.cursorX, y: this.state.cursorY };
  }

  takeReplies(): string {
    const value = this.replies;
    this.replies = "";
    return value;
  }

  takeTitle(): string | undefined {
    if (!this.pendingTitle) return undefined;
    const value = this.pendingTitle.value;
    this.pendingTitle = null;
    return value;
  }

  resize(cols: number, rows: number): void {
    const nextCols = Math.max(1, Math.trunc(cols));
    const nextRows = Math.max(1, Math.trunc(rows));
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    if (this.altActive && this.mainState) {
      this.state = reflowState(this.state, nextCols, nextRows, false);
      this.mainState = reflowState(this.mainState, nextCols, nextRows, true);
    } else {
      this.state = reflowState(this.state, nextCols, nextRows, true);
    }
  }

  write(data: string): void {
    for (let index = 0; index < data.length; ) {
      const cp = data.codePointAt(index)!;
      const ch = String.fromCodePoint(cp);
      index += ch.length;
      this.step(ch, cp);
    }
  }

  formatPlain(): string {
    return this.state.grid.map(rowText).join("\n");
  }

  formatRows(lines?: number): string[] {
    const state = this.state;
    const all = this.altActive ? state.grid : [...state.history, ...state.grid];
    const wanted = lines === undefined ? this.rows : Math.trunc(lines);
    if (wanted <= 0) return [];
    const count = Math.min(wanted, all.length);
    return all.slice(all.length - count).map(rowText);
  }

  formatCheckpoint(): string {
    const state = this.state;
    let out = "\x1b[0m\x1b[2J\x1b[H";
    for (let y = 0; y < state.grid.length; y++) {
      const text = rowText(state.grid[y]!);
      if (text) out += `\x1b[${y + 1};1H${text}`;
    }
    out += `\x1b[${state.cursorY + 1};${state.cursorX + 1}H`;
    return out;
  }

  // -------------------------------------------------------------------------
  // Parser
  // -------------------------------------------------------------------------

  private step(ch: string, cp: number): void {
    switch (this.mode) {
      case "ground":
        if (cp === 0x1b) {
          this.mode = "escape";
        } else if (cp === 0x0d) {
          this.state.cursorX = 0;
          this.state.wrapPending = false;
        } else if (cp === 0x0a) {
          this.lineFeed();
        } else if (cp === 0x08) {
          this.state.wrapPending = false;
          this.state.cursorX = Math.max(0, this.state.cursorX - 1);
        } else if (cp === 0x09) {
          this.tabForward(1);
        } else if (cp === 0x07 || cp === 0x0b || cp === 0x0c || cp === 0x0e || cp === 0x0f) {
          // Ignore bell, vertical tab, form feed, shifts.
        } else if (cp < 0x20 || cp === 0x7f) {
          // Ignore other C0 controls.
        } else {
          this.putChar(ch, cp);
        }
        return;

      case "escape":
        this.handleEscape(ch);
        return;

      case "csi":
        if (cp === 0x1b) {
          this.mode = "escape";
          this.csi = "";
          return;
        }
        if (cp === 0x18 || cp === 0x1a) {
          this.mode = "ground";
          this.csi = "";
          return;
        }
        if (cp >= 0x40 && cp <= 0x7e) {
          const final = ch;
          const sequence = this.csi;
          this.csi = "";
          this.mode = "ground";
          this.handleCsi(sequence, final);
          return;
        }
        if (this.csi.length < 4096) this.csi += ch;
        return;

      case "osc":
        if (cp === 0x07) {
          this.finishOsc();
        } else if (cp === 0x1b) {
          this.mode = "osc_esc";
        } else if (cp === 0x18 || cp === 0x1a) {
          this.osc = "";
          this.mode = "ground";
        } else if (this.osc.length < MAX_OSC_LENGTH) {
          this.osc += ch;
        }
        return;

      case "osc_esc":
        if (ch === "\\") {
          this.finishOsc();
        } else if (cp === 0x1b) {
          // Stay waiting for ST.
        } else {
          this.mode = "osc";
          if (this.osc.length < MAX_OSC_LENGTH) this.osc += ch;
        }
        return;

      case "string":
        if (cp === 0x07) this.mode = "ground";
        else if (cp === 0x1b) this.mode = "string_esc";
        else if (cp === 0x18 || cp === 0x1a) this.mode = "ground";
        return;

      case "string_esc":
        if (ch === "\\") this.mode = "ground";
        else if (cp === 0x1b) {
          // Stay waiting for ST.
        } else this.mode = "string";
        return;

      case "charset":
        this.mode = "ground";
        return;
    }
  }

  private handleEscape(ch: string): void {
    this.mode = "ground";
    switch (ch) {
      case "[":
        this.csi = "";
        this.mode = "csi";
        break;
      case "]":
        this.osc = "";
        this.mode = "osc";
        break;
      case "P":
      case "_":
      case "^":
      case "X":
        this.mode = "string";
        break;
      case "(":
      case ")":
      case "*":
      case "+":
      case "-":
      case ".":
      case "/":
        this.mode = "charset";
        break;
      case "7":
        this.saveCursor();
        break;
      case "8":
        this.restoreCursor();
        break;
      case "D":
        this.lineFeed();
        break;
      case "E":
        this.state.cursorX = 0;
        this.state.wrapPending = false;
        this.lineFeed();
        break;
      case "M":
        this.reverseIndex();
        break;
      case "H":
        this.state.tabStops.add(this.state.cursorX);
        break;
      case "c":
        this.reset();
        break;
      case "\\":
      case "=":
      case ">":
      default:
        break;
    }
  }

  private finishOsc(): void {
    const content = this.osc;
    this.osc = "";
    this.mode = "ground";
    const separator = content.indexOf(";");
    const code = separator === -1 ? content : content.slice(0, separator);
    if (code === "0" || code === "1" || code === "2") {
      const value = separator === -1 ? "" : content.slice(separator + 1);
      this.pendingTitle = { value };
    }
  }

  private reset(): void {
    this.altActive = false;
    this.mainState = null;
    this.state = createState(this.cols, this.rows);
    this.mode = "ground";
    this.csi = "";
    this.osc = "";
  }

  private putChar(ch: string, cp: number): void {
    const width = charWidth(cp, ch);
    if (width === 0) {
      const row = this.state.grid[this.state.cursorY]!;
      const last = this.state.wrapPending ? this.state.cursorX : this.state.cursorX - 1;
      if (last >= 0 && last < this.cols) row.cells[last] = `${row.cells[last] ?? ""}${ch}`;
      return;
    }
    if (this.state.wrapPending) {
      const row = this.state.grid[this.state.cursorY]!;
      row.wrapped = true;
      this.state.cursorX = 0;
      this.state.wrapPending = false;
      this.lineFeed();
    }
    if (width === 2 && this.state.cursorX >= this.cols - 1) {
      if (this.state.cursorX > 0) {
        const row = this.state.grid[this.state.cursorY]!;
        row.wrapped = true;
        this.state.cursorX = 0;
        this.lineFeed();
      }
    }
    const row = this.state.grid[this.state.cursorY]!;
    row.cells[this.state.cursorX] = ch;
    if (width === 2 && this.state.cursorX + 1 < this.cols) {
      row.cells[this.state.cursorX + 1] = "";
    }
    this.state.cursorX += width;
    if (this.state.cursorX >= this.cols) {
      this.state.cursorX = this.cols - 1;
      this.state.wrapPending = true;
    }
  }

  private lineFeed(): void {
    this.state.wrapPending = false;
    if (this.state.cursorY === this.state.scrollBottom) {
      this.scrollUp(1);
    } else if (this.state.cursorY < this.rows - 1) {
      this.state.cursorY += 1;
    }
  }

  private reverseIndex(): void {
    this.state.wrapPending = false;
    if (this.state.cursorY === this.state.scrollTop) {
      this.scrollDown(1);
    } else if (this.state.cursorY > 0) {
      this.state.cursorY -= 1;
    }
  }

  private scrollUp(lines: number): void {
    const top = clamp(this.state.scrollTop, 0, this.rows - 1);
    const bottom = clamp(this.state.scrollBottom, top, this.rows - 1);
    for (let n = 0; n < lines; n++) {
      const removed = this.state.grid[top]!;
      if (!this.altActive && top === 0 && bottom === this.rows - 1) {
        this.state.history.push(removed);
        if (this.state.history.length > HISTORY_ROW_LIMIT) {
          this.state.history.splice(0, this.state.history.length - HISTORY_ROW_LIMIT);
        }
      }
      for (let y = top; y < bottom; y++) {
        this.state.grid[y] = this.state.grid[y + 1]!;
      }
      this.state.grid[bottom] = blankRow(this.cols);
    }
  }

  private scrollDown(lines: number): void {
    const top = clamp(this.state.scrollTop, 0, this.rows - 1);
    const bottom = clamp(this.state.scrollBottom, top, this.rows - 1);
    for (let n = 0; n < lines; n++) {
      for (let y = bottom; y > top; y--) {
        this.state.grid[y] = this.state.grid[y - 1]!;
      }
      this.state.grid[top] = blankRow(this.cols);
    }
  }

  private saveCursor(): void {
    this.state.savedCursor = { x: this.state.cursorX, y: this.state.cursorY };
  }

  private restoreCursor(): void {
    const saved = this.state.savedCursor;
    if (!saved) return;
    this.state.cursorX = clamp(saved.x, 0, this.cols - 1);
    this.state.cursorY = clamp(saved.y, 0, this.rows - 1);
    this.state.wrapPending = false;
  }

  private tabForward(count: number): void {
    this.state.wrapPending = false;
    for (let n = 0; n < count; n++) {
      let next = this.cols - 1;
      let found = false;
      for (const stop of [...this.state.tabStops].sort((a, b) => a - b)) {
        if (stop > this.state.cursorX) {
          next = clamp(stop, 0, this.cols - 1);
          found = true;
          break;
        }
      }
      this.state.cursorX = found ? next : this.cols - 1;
    }
  }

  private tabBackward(count: number): void {
    this.state.wrapPending = false;
    for (let n = 0; n < count; n++) {
      let previous = 0;
      for (const stop of [...this.state.tabStops].sort((a, b) => b - a)) {
        if (stop < this.state.cursorX) {
          previous = stop;
          break;
        }
      }
      this.state.cursorX = previous;
    }
  }

  private handleCsi(sequence: string, final: string): void {
    let prefix = "";
    let body = sequence;
    if (body.length > 0 && (body[0] === "?" || body[0] === ">" || body[0] === "<" || body[0] === "=")) {
      prefix = body[0]!;
      body = body.slice(1);
    }
    // Strip intermediate bytes.
    body = body.replace(/[ -/]/g, "");
    const params = body.split(";").map((part) => {
      if (part === "") return 0;
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    const p = (index: number, fallback: number): number => {
      const value = params[index];
      return value === undefined || value === 0 ? fallback : value;
    };
    const state = this.state;
    const clearWrap = () => {
      state.wrapPending = false;
    };

    switch (final) {
      case "A":
        clearWrap();
        state.cursorY = clamp(state.cursorY - p(0, 1), 0, this.rows - 1);
        break;
      case "B":
        clearWrap();
        state.cursorY = clamp(state.cursorY + p(0, 1), 0, this.rows - 1);
        break;
      case "C":
        clearWrap();
        state.cursorX = clamp(state.cursorX + p(0, 1), 0, this.cols - 1);
        break;
      case "D":
        clearWrap();
        state.cursorX = clamp(state.cursorX - p(0, 1), 0, this.cols - 1);
        break;
      case "E":
        clearWrap();
        state.cursorX = 0;
        state.cursorY = clamp(state.cursorY + p(0, 1), 0, this.rows - 1);
        break;
      case "F":
        clearWrap();
        state.cursorX = 0;
        state.cursorY = clamp(state.cursorY - p(0, 1), 0, this.rows - 1);
        break;
      case "G":
      case "`":
        clearWrap();
        state.cursorX = clamp(p(0, 1) - 1, 0, this.cols - 1);
        break;
      case "H":
      case "f":
        clearWrap();
        state.cursorY = clamp(p(0, 1) - 1, 0, this.rows - 1);
        state.cursorX = clamp(p(1, 1) - 1, 0, this.cols - 1);
        break;
      case "d":
        clearWrap();
        state.cursorY = clamp(p(0, 1) - 1, 0, this.rows - 1);
        break;
      case "e":
        clearWrap();
        state.cursorY = clamp(state.cursorY + p(0, 1), 0, this.rows - 1);
        break;
      case "a":
        clearWrap();
        state.cursorX = clamp(state.cursorX + p(0, 1), 0, this.cols - 1);
        break;
      case "J":
        this.eraseDisplay(params[0] ?? 0);
        break;
      case "K":
        this.eraseLine(params[0] ?? 0);
        break;
      case "X": {
        const n = p(0, 1);
        const row = state.grid[state.cursorY]!;
        for (let x = state.cursorX; x < Math.min(this.cols, state.cursorX + n); x++) row.cells[x] = " ";
        break;
      }
      case "@": {
        const n = p(0, 1);
        const row = state.grid[state.cursorY]!;
        for (let i = 0; i < n; i++) row.cells.splice(state.cursorX, 0, " ");
        row.cells.length = this.cols;
        break;
      }
      case "P": {
        const n = p(0, 1);
        const row = state.grid[state.cursorY]!;
        row.cells.splice(state.cursorX, n);
        while (row.cells.length < this.cols) row.cells.push(" ");
        break;
      }
      case "L": {
        if (state.cursorY < state.scrollTop || state.cursorY > state.scrollBottom) break;
        const count = Math.min(p(0, 1), state.scrollBottom - state.cursorY + 1);
        for (let n = 0; n < count; n++) {
          state.grid.splice(state.scrollBottom, 1);
          state.grid.splice(state.cursorY, 0, blankRow(this.cols));
        }
        break;
      }
      case "M": {
        if (state.cursorY < state.scrollTop || state.cursorY > state.scrollBottom) break;
        const count = Math.min(p(0, 1), state.scrollBottom - state.cursorY + 1);
        for (let n = 0; n < count; n++) {
          state.grid.splice(state.cursorY, 1);
          state.grid.splice(state.scrollBottom, 0, blankRow(this.cols));
        }
        break;
      }
      case "S":
        this.scrollUp(p(0, 1));
        break;
      case "T":
        this.scrollDown(p(0, 1));
        break;
      case "r": {
        const top = clamp(p(0, 1) - 1, 0, this.rows - 1);
        const bottom = clamp(p(1, this.rows) - 1, 0, this.rows - 1);
        if (bottom > top) {
          state.scrollTop = top;
          state.scrollBottom = bottom;
          state.cursorX = 0;
          state.cursorY = 0;
          state.wrapPending = false;
        }
        break;
      }
      case "s":
        if (params.length === 0 || (params.length === 1 && params[0] === 0)) this.saveCursor();
        break;
      case "u":
        this.restoreCursor();
        break;
      case "g": {
        const mode = params[0] ?? 0;
        if (mode === 0) state.tabStops.delete(state.cursorX);
        else if (mode === 3) state.tabStops.clear();
        break;
      }
      case "I":
        this.tabForward(p(0, 1));
        break;
      case "Z":
        this.tabBackward(p(0, 1));
        break;
      case "n": {
        const mode = params[0] ?? 0;
        if (mode === 5) this.replies += "\x1b[0n";
        else if (mode === 6) this.replies += `\x1b[${state.cursorY + 1};${state.cursorX + 1}R`;
        break;
      }
      case "c":
        if (prefix === ">") this.replies += "\x1b[>1;10;0c";
        else if (prefix === "") this.replies += "\x1b[?1;2c";
        break;
      case "h":
      case "l": {
        const enable = final === "h";
        if (prefix === "?") {
          const modes = params.length === 0 ? [0] : params;
          for (const mode of modes) {
            if (mode === 1049 || mode === 1047 || mode === 47) {
              if (enable) this.enterAltScreen();
              else this.exitAltScreen();
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }

  private eraseLine(mode: number): void {
    const state = this.state;
    const row = state.grid[state.cursorY]!;
    if (mode === 0) {
      for (let x = state.cursorX; x < this.cols; x++) row.cells[x] = " ";
      row.wrapped = false;
    } else if (mode === 1) {
      for (let x = 0; x <= state.cursorX; x++) row.cells[x] = " ";
    } else if (mode === 2) {
      row.cells = Array.from({ length: this.cols }, () => " ");
      row.wrapped = false;
    }
  }

  private eraseDisplay(mode: number): void {
    const state = this.state;
    if (mode === 0) {
      this.eraseLine(0);
      for (let y = state.cursorY + 1; y < this.rows; y++) state.grid[y] = blankRow(this.cols);
    } else if (mode === 1) {
      this.eraseLine(1);
      for (let y = 0; y < state.cursorY; y++) state.grid[y] = blankRow(this.cols);
    } else if (mode === 2 || mode === 3) {
      for (let y = 0; y < this.rows; y++) state.grid[y] = blankRow(this.cols);
      if (mode === 3 && !this.altActive) state.history = [];
    }
  }

  private enterAltScreen(): void {
    if (this.altActive) return;
    this.mainState = this.state;
    this.state = createState(this.cols, this.rows);
    this.altActive = true;
  }

  private exitAltScreen(): void {
    if (!this.altActive || !this.mainState) return;
    this.state = this.mainState;
    this.mainState = null;
    this.altActive = false;
    this.state.scrollTop = 0;
    this.state.scrollBottom = this.rows - 1;
  }
}

// ---------------------------------------------------------------------------
// Output replay ring buffer
// ---------------------------------------------------------------------------

interface OutputChunk {
  start: number;
  data: Buffer;
}

class OutputBuffer {
  private readonly chunks: OutputChunk[] = [];
  private readonly capacity: number;
  private size = 0;
  head = 0;
  tail = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  append(bytes: Buffer): void {
    if (bytes.length === 0) return;
    const start = this.tail;
    const data = Buffer.from(bytes);
    this.tail += data.length;
    this.chunks.push({ start, data });
    this.size += data.length;
    while (this.size > this.capacity) {
      const excess = this.size - this.capacity;
      const first = this.chunks[0];
      if (!first) break;
      if (first.data.length <= excess) {
        this.chunks.shift();
        this.size -= first.data.length;
      } else {
        first.data = first.data.subarray(excess);
        first.start += excess;
        this.size -= excess;
      }
    }
    this.head = this.tail - this.size;
  }

  readFrom(requestedOffset: number): PersistentPtyReplay {
    if (requestedOffset > this.tail) {
      throw new HttpError(503, "ServiceUnavailableError", `requested offset ${requestedOffset} is beyond tail ${this.tail}`, {
        service: "opencode-pty",
      });
    }
    const availableOffset = Math.max(requestedOffset, this.head);
    const parts: Buffer[] = [];
    for (const chunk of this.chunks) {
      const end = chunk.start + chunk.data.length;
      if (end <= availableOffset) continue;
      const skip = Math.max(0, availableOffset - chunk.start);
      parts.push(chunk.data.subarray(skip));
    }
    return {
      requestedOffset,
      availableOffset,
      endOffset: this.tail,
      truncated: requestedOffset < this.head,
      data: parts.length > 0 ? Buffer.concat(parts) : Buffer.alloc(0),
    };
  }
}

// ---------------------------------------------------------------------------
// Persistent PTY manager
// ---------------------------------------------------------------------------

interface Subscription {
  id: string;
  role: "controller" | "observer";
  lastControl: number;
  active: boolean;
  detached: boolean;
  pending: PersistentPtyStreamEvent[];
  ended: boolean;
  endSent: boolean;
  onEvent: (event: PersistentPtyStreamEvent) => void;
  onEnd: () => void;
}

interface PersistentRecord {
  info: {
    id: string;
    sessionID: string;
    createTitle: string;
    userTitle: string | null;
    oscTitle: string | null;
    title: string;
    foregroundProcess: string | null;
    command: string;
    args: string[];
    cwd: string;
    status: PersistentPtyStatus;
    pid: number;
    exitCode?: number;
    size: { cols: number; rows: number };
  };
  directory: string;
  pty: IPty;
  screen: TerminalScreen;
  output: OutputBuffer;
  subscriptions: Map<string, Subscription>;
  controller: string | null;
  generation: number;
  removed: boolean;
}

interface PersistentTicket {
  ptyID: string;
  expiresAt: number;
}

const OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024;
const TICKET_TTL_MS = 60_000;
const TICKET_LIMIT = 10_000;

function persistentNotFound(id: string): HttpError {
  return new HttpError(404, "PtyNotFoundError", `PTY session not found: ${id}`, { ptyID: id });
}

function persistentUnavailable(message: string): HttpError {
  return new HttpError(503, "ServiceUnavailableError", message, { service: "opencode-pty" });
}

export class PersistentPtyManager {
  private readonly records = new Map<string, PersistentRecord>();
  private readonly current = new Map<string, string>();
  private readonly tickets = new Map<string, PersistentTicket>();
  private nextID = 0;
  private readonly now: () => number;
  private readonly events: PersistentPtyEventSink;

  constructor(events: PersistentPtyEventSink, now: () => number = Date.now) {
    this.events = events;
    this.now = now;
  }

  list(sessionID?: string): PersistentPtyInfo[] {
    const out: PersistentPtyInfo[] = [];
    for (const record of this.records.values()) {
      if (sessionID !== undefined && record.info.sessionID !== sessionID) continue;
      out.push(this.copyInfo(record));
    }
    return out;
  }

  get(id: string): PersistentPtyInfo | undefined {
    const record = this.records.get(id);
    return record ? this.copyInfo(record) : undefined;
  }

  private require(id: string): PersistentRecord {
    const record = this.records.get(id);
    if (!record || record.removed) throw persistentNotFound(id);
    return record;
  }

  private copyInfo(record: PersistentRecord): PersistentPtyInfo {
    const info: PersistentPtyInfo = {
      id: record.info.id,
      title: record.info.title,
      command: record.info.command,
      args: [...record.info.args],
      cwd: record.info.cwd,
      status: record.info.status,
      pid: record.info.pid,
      ...(record.info.exitCode !== undefined ? { exitCode: record.info.exitCode } : {}),
      sessionID: record.info.sessionID,
      userTitle: record.info.userTitle,
      foregroundProcess: record.info.foregroundProcess,
      size: { cols: record.info.size.cols, rows: record.info.size.rows },
      output: { head: record.output.head, tail: record.output.tail },
    };
    return info;
  }

  async create(sessionID: string, input: PersistentPtyCreateInput, directory: string): Promise<PersistentPtyInfo> {
    const cwd = resolve(input.cwd ?? "/");
    let cwdOk = false;
    try {
      cwdOk = statSync(cwd).isDirectory();
    } catch {
      cwdOk = false;
    }
    if (!cwdOk) {
      throw new HttpError(400, "InvalidRequestError", `cwd is not a directory: ${cwd}`, {
        kind: "invalid_cwd",
        field: "cwd",
      });
    }
    const command = input.command ?? selectDefaultShell();
    const args = [...(input.args ?? [])];
    const cols = input.size?.cols ?? 80;
    const rows = input.size?.rows ?? 24;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...(input.env ?? {}),
      TERM: "xterm-256color",
      OPENCODE_TERMINAL: "1",
    };
    let pty: IPty;
    try {
      pty = spawnPty(command, args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd,
        env,
      });
    } catch (error) {
      throw persistentUnavailable(`Persistent PTY sessions are unavailable: ${errorMessage(error)}`);
    }
    this.nextID += 1;
    const id = `pty_persistent_${this.nextID}`;
    const createTitle = input.title ?? "";
    const record: PersistentRecord = {
      info: {
        id,
        sessionID,
        createTitle,
        userTitle: null,
        oscTitle: null,
        title: createTitle,
        foregroundProcess: null,
        command,
        args,
        cwd,
        status: "running",
        pid: Math.max(0, Math.trunc(pty.pid)),
        size: { cols, rows },
      },
      directory: resolve(directory),
      pty,
      screen: new TerminalScreen(cols, rows),
      output: new OutputBuffer(OUTPUT_LIMIT_BYTES),
      subscriptions: new Map(),
      controller: null,
      generation: 0,
      removed: false,
    };
    pty.onData((chunk) => {
      if (record.removed || record.info.status !== "running") return;
      this.handleOutput(record, chunk);
    });
    pty.onExit(({ exitCode }) => {
      this.handleExit(record, exitCode);
    });
    this.records.set(id, record);
    this.events(
      "persistent-pty.added",
      { sessionID, terminal: this.copyInfo(record) },
      record.directory,
    );
    return this.copyInfo(record);
  }

  private handleOutput(record: PersistentRecord, text: string): void {
    if (!text) return;
    const bytes = Buffer.from(text, "utf8");
    record.output.append(bytes);
    record.screen.write(text);
    const replies = record.screen.takeReplies();
    if (replies) {
      try {
        if (record.info.status === "running" && !record.removed) record.pty.write(replies);
      } catch {
        // The child may have exited while answering a terminal query.
      }
    }
    this.broadcast(record, { type: "output", data: bytes });
    const nextTitle = record.screen.takeTitle();
    if (nextTitle !== undefined) {
      record.info.oscTitle = nextTitle.length > 0 ? nextTitle : null;
      this.refreshTitle(record, true);
    }
  }

  private refreshTitle(record: PersistentRecord, broadcast: boolean): boolean {
    const title = record.info.userTitle ?? record.info.oscTitle ?? record.info.createTitle;
    if (title === record.info.title) return false;
    record.info.title = title;
    if (broadcast) this.broadcast(record, { type: "title_changed", title });
    return true;
  }

  private handleExit(record: PersistentRecord, exitCode: number): void {
    if (record.removed || record.info.status === "exited") return;
    record.info.status = "exited";
    record.info.exitCode = Math.max(0, Math.trunc(exitCode));
    const finalOffset = record.output.tail;
    const subscriptions = [...record.subscriptions.values()];
    for (const sub of subscriptions) {
      this.deliver(record, sub, {
        type: "exited",
        exitCode: record.info.exitCode,
        finalOffset,
      });
      sub.ended = true;
    }
    for (const sub of subscriptions) {
      if (sub.active && !sub.endSent) {
        sub.endSent = true;
        try {
          sub.onEnd();
        } catch {
          // Transport already gone.
        }
      }
    }
    record.subscriptions.clear();
    if (subscriptions.length > 0) {
      // OpenCode removes visibly exited terminals once their attached clients see the exit.
      this.removeRecord(record, true, false);
    }
  }

  private broadcast(record: PersistentRecord, event: PersistentPtyStreamEvent): void {
    for (const sub of [...record.subscriptions.values()]) {
      this.deliver(record, sub, event);
    }
  }

  private deliver(record: PersistentRecord, sub: Subscription, event: PersistentPtyStreamEvent): void {
    if (sub.detached) return;
    if (!sub.active) {
      sub.pending.push(event);
      return;
    }
    try {
      sub.onEvent(event);
    } catch {
      this.detachSubscription(record, sub.id, true);
    }
  }

  private activate(record: PersistentRecord, sub: Subscription): void {
    if (sub.active || sub.detached) return;
    sub.active = true;
    const pending = sub.pending.splice(0);
    try {
      for (const event of pending) sub.onEvent(event);
    } catch {
      this.detachSubscription(record, sub.id, true);
      return;
    }
    if (sub.ended && !sub.endSent && !sub.detached) {
      sub.endSent = true;
      try {
        sub.onEnd();
      } catch {
        // Transport already gone.
      }
    }
  }

  private detachSubscription(record: PersistentRecord, attachmentID: string, broadcastChange: boolean): void {
    const sub = record.subscriptions.get(attachmentID);
    if (!sub || sub.detached) return;
    sub.detached = true;
    sub.pending.length = 0;
    record.subscriptions.delete(attachmentID);
    if (record.controller === attachmentID) {
      record.generation += 1;
      record.controller = this.promoteLatest(record, record.generation);
      if (broadcastChange && record.subscriptions.size > 0) {
        this.broadcast(record, {
          type: "controller_changed",
          attachmentID: record.controller,
          generation: record.generation,
        });
      }
    }
  }

  private promoteLatest(record: PersistentRecord, generation: number): string | null {
    let chosen: Subscription | null = null;
    for (const sub of record.subscriptions.values()) {
      if (sub.detached) continue;
      if (!chosen || sub.lastControl > chosen.lastControl) chosen = sub;
    }
    if (!chosen) return null;
    chosen.role = "controller";
    chosen.lastControl = generation;
    return chosen.id;
  }

  private promoteController(record: PersistentRecord, sub: Subscription): void {
    if (record.controller === sub.id) {
      sub.role = "controller";
      return;
    }
    if (record.controller) {
      const previous = record.subscriptions.get(record.controller);
      if (previous) previous.role = "observer";
    }
    record.generation += 1;
    record.controller = sub.id;
    sub.role = "controller";
    sub.lastControl = record.generation;
    this.broadcast(record, {
      type: "controller_changed",
      attachmentID: sub.id,
      generation: record.generation,
    });
  }

  attach(
    id: string,
    input: {
      cursor: number;
      attachmentID: string;
      role: "controller" | "observer";
      takeover: boolean;
      onEvent: (event: PersistentPtyStreamEvent) => void;
      onEnd: () => void;
    },
  ): PersistentPtyAttachment {
    const record = this.require(id);
    const replay = record.output.readFrom(input.cursor);
    if (
      input.role === "controller" &&
      record.controller !== null &&
      record.controller !== input.attachmentID &&
      !input.takeover
    ) {
      throw persistentUnavailable(`terminal already has controller ${record.controller}`);
    }
    const existing = record.subscriptions.get(input.attachmentID);
    if (existing) {
      existing.detached = true;
      existing.pending.length = 0;
      record.subscriptions.delete(input.attachmentID);
    }
    const sub: Subscription = {
      id: input.attachmentID,
      role: input.role,
      lastControl: 0,
      active: false,
      detached: false,
      pending: [],
      ended: false,
      endSent: false,
      onEvent: input.onEvent,
      onEnd: input.onEnd,
    };
    if (input.role === "controller") {
      if (record.controller !== null && record.controller !== input.attachmentID) {
        const previous = record.subscriptions.get(record.controller);
        if (previous) previous.role = "observer";
      }
      if (record.controller !== input.attachmentID) {
        record.generation += 1;
        record.controller = input.attachmentID;
      }
      sub.role = "controller";
      sub.lastControl = record.generation;
    }
    record.subscriptions.set(input.attachmentID, sub);
    if (input.role === "controller") {
      this.current.set(record.info.sessionID, id);
      this.broadcast(record, {
        type: "controller_changed",
        attachmentID: record.controller,
        generation: record.generation,
      });
    }
    if (record.info.status === "exited") {
      this.deliver(record, sub, {
        type: "exited",
        exitCode: record.info.exitCode ?? null,
        finalOffset: record.output.tail,
      });
      sub.ended = true;
      queueMicrotask(() => {
        if (this.records.get(id) === record && !record.removed) this.removeRecord(record, true, false);
      });
    }
    return {
      info: this.copyInfo(record),
      role: input.role,
      generation: record.generation,
      replay,
      activate: () => this.activate(record, sub),
      detach: () => {
        const current = this.records.get(id);
        if (current === record) this.detachSubscription(record, input.attachmentID, true);
      },
    };
  }

  control(id: string, attachmentID: string, cols: number, rows: number): void {
    const record = this.require(id);
    const sub = record.subscriptions.get(attachmentID);
    if (!sub || sub.detached) {
      throw persistentUnavailable(`attachment ${attachmentID} is not subscribed`);
    }
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) return;
    this.promoteController(record, sub);
    this.applyControlSize(record, cols, rows);
    this.current.set(record.info.sessionID, id);
  }

  input(id: string, attachmentID: string, cols: number, rows: number, data: Uint8Array): void {
    const record = this.require(id);
    const sub = record.subscriptions.get(attachmentID);
    if (!sub || sub.detached) {
      throw persistentUnavailable(`attachment ${attachmentID} is not subscribed`);
    }
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) return;
    this.promoteController(record, sub);
    this.applyControlSize(record, cols, rows);
    if (record.info.status === "running") {
      try {
        record.pty.write(Buffer.from(data));
      } catch {
        // The child may have exited between the status check and the write.
      }
    }
    this.current.set(record.info.sessionID, id);
  }

  private applyControlSize(record: PersistentRecord, cols: number, rows: number): void {
    if (record.info.size.cols === cols && record.info.size.rows === rows) return;
    try {
      if (record.info.status !== "running") return;
      record.pty.resize(cols, rows);
      record.screen.resize(cols, rows);
      record.info.size = { cols, rows };
    } catch (error) {
      throw persistentUnavailable(errorMessage(error));
    }
    this.broadcast(record, {
      type: "resized",
      cols,
      rows,
      generation: record.generation,
      checkpoint: Buffer.from(record.screen.formatCheckpoint(), "utf8"),
    });
  }

  update(id: string, input: PersistentPtyUpdateInput): PersistentPtyInfo {
    const record = this.require(id);
    if (input.size) {
      if (record.controller === null) {
        if (input.attachmentID !== undefined) {
          throw persistentUnavailable(`attachment ${input.attachmentID} is not the terminal controller`);
        }
      } else if (record.controller !== input.attachmentID) {
        throw persistentUnavailable(`attachment ${input.attachmentID ?? "(none)"} is not the terminal controller`);
      }
      try {
        if (record.info.status !== "running") throw new Error("terminal child has exited");
        record.pty.resize(input.size.cols, input.size.rows);
        record.screen.resize(input.size.cols, input.size.rows);
        record.info.size = { cols: input.size.cols, rows: input.size.rows };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw persistentUnavailable(errorMessage(error));
      }
      this.current.set(record.info.sessionID, id);
      this.broadcast(record, {
        type: "resized",
        cols: input.size.cols,
        rows: input.size.rows,
        generation: record.generation,
        checkpoint: Buffer.from(record.screen.formatCheckpoint(), "utf8"),
      });
    }
    if (input.title !== undefined) {
      record.info.userTitle = typeof input.title === "string" && input.title.length > 0 ? input.title : null;
      this.refreshTitle(record, true);
      this.events(
        "persistent-pty.updated",
        { sessionID: record.info.sessionID, terminal: this.copyInfo(record) },
        record.directory,
      );
    }
    return this.copyInfo(record);
  }

  snapshot(id: string): PersistentPtySnapshot {
    const record = this.require(id);
    return {
      info: this.copyInfo(record),
      text: record.screen.formatPlain(),
      checkpoint: Buffer.from(record.screen.formatCheckpoint(), "utf8"),
      cursor: record.screen.cursor(),
    };
  }

  read(sessionID: string, lines?: number): PersistentPtyReadResult | null {
    const id = this.current.get(sessionID);
    if (!id) return null;
    const record = this.records.get(id);
    if (!record || record.removed || record.info.sessionID !== sessionID) {
      if (this.current.get(sessionID) === id) this.current.delete(sessionID);
      return null;
    }
    return {
      ptyID: record.info.id,
      title: record.info.title,
      cwd: record.info.cwd,
      foregroundProcess: record.info.foregroundProcess,
      screen: {
        text: record.screen.formatRows(lines).join("\n"),
        cols: record.info.size.cols,
        rows: record.info.size.rows,
        cursor: record.screen.cursor(),
      },
    };
  }

  remove(id: string): void {
    const record = this.require(id);
    this.removeRecord(record, true, true);
  }

  removeSession(sessionID: string): void {
    for (const record of [...this.records.values()]) {
      if (record.info.sessionID !== sessionID) continue;
      if (this.records.get(record.info.id) === record) this.removeRecord(record, true, true);
    }
  }

  private removeRecord(record: PersistentRecord, publish: boolean, notifySubscriptions: boolean): void {
    if (record.removed) return;
    record.removed = true;
    if (this.records.get(record.info.id) === record) this.records.delete(record.info.id);
    for (const [sessionID, id] of [...this.current.entries()]) {
      if (id === record.info.id) this.current.delete(sessionID);
    }
    const subscriptions = [...record.subscriptions.values()];
    record.subscriptions.clear();
    for (const sub of subscriptions) {
      sub.detached = true;
      sub.pending.length = 0;
      if (notifySubscriptions && sub.active && !sub.endSent) {
        sub.endSent = true;
        try {
          sub.onEnd();
        } catch {
          // Transport already gone.
        }
      }
      if (notifySubscriptions && !sub.active && !sub.endSent) {
        sub.ended = true;
        sub.endSent = true;
      }
    }
    if (record.info.status === "running") {
      try {
        record.pty.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      const timer = setTimeout(() => {
        try {
          if (record.info.status === "running") record.pty.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, 500);
      timer.unref?.();
    }
    if (publish) {
      this.events(
        "persistent-pty.removed",
        { sessionID: record.info.sessionID, ptyID: record.info.id },
        record.directory,
      );
    }
  }

  issueTicket(id: string): { ticket: string; expires_in: number } {
    this.require(id);
    const now = this.now();
    for (const [key, value] of this.tickets) {
      if (value.expiresAt <= now) this.tickets.delete(key);
    }
    if (this.tickets.size >= TICKET_LIMIT) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
    }
    const ticket = randomUUID();
    this.tickets.set(ticket, { ptyID: id, expiresAt: now + TICKET_TTL_MS });
    return { ticket, expires_in: Math.round(TICKET_TTL_MS / 1000) };
  }

  consumeTicket(ticket: string, id: string): boolean {
    const stored = this.tickets.get(ticket);
    if (!stored) return false;
    this.tickets.delete(ticket);
    if (stored.expiresAt <= this.now()) return false;
    return stored.ptyID === id;
  }

  shutdown(): void {
    const records = [...this.records.values()];
    this.current.clear();
    this.tickets.clear();
    for (const record of records) {
      this.removeRecord(record, false, true);
    }
  }

  async closeAll(): Promise<void> {
    this.shutdown();
  }
}
