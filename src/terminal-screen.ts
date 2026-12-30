// T6227: what a supervised Claude session's terminal shows now, replayed from the log its holder keeps, to know that the
// prompt is there and empty before a key is given to it. A sequence not known here, or a cell nobody drew, is unknown.
const ROWS = 40, COLUMNS = 120;
interface Cell { char: string; dim: boolean }
export interface Screen { rows: (Cell | undefined)[][]; x: number; y: number }

/** `whole`: the text begins with the terminal's first byte, so what nobody drew is blank. Undefined: a sequence it cannot follow. */
export function screenOf(text: string, whole: boolean): Screen | undefined {
  const blank = (): (Cell | undefined)[] => Array.from({ length: COLUMNS }, () => ({ char: ' ', dim: false }));
  const rows = Array.from({ length: ROWS }, () => whole ? blank() : Array.from({ length: COLUMNS }, () => undefined as Cell | undefined));
  let x = 0, y = 0, dim = false, saved = [0, 0];
  const at = (value: number, end: number) => Math.min(Math.max(value, 0), end - 1);
  const down = () => { if (y < ROWS - 1) y++; else { rows.shift(); rows.push(blank()); } };
  const part = /\x1b\](?:[^\x07\x1b])*(?:\x07|\x1b\\)|\x1b\[([?<>=]?)([0-9;:]*)([ -/]*)([@-~])|\x1b[()][0-9A-Za-z]|\x1b([^[\]()])|([\s\S])/gu;
  for (const m of text.matchAll(part)) {
    const [whole_, mark, given, between, end, short, char] = m;
    if (char !== undefined) {
      if (char === '\r') x = 0;
      else if (char === '\n') down();
      else if (char === '\b') x = Math.max(0, x - 1);
      else if (char === '\t') x = at((Math.floor(x / 8) + 1) * 8, COLUMNS);
      else if (char === '\x1b') return undefined;
      else if (char >= ' ' && char !== '\x7f') {
        if (x === COLUMNS) { x = 0; down(); }
        rows[y][x++] = { char, dim };
      }
      continue;
    }
    if (short !== undefined) {
      if (short === '7') saved = [x, y]; else if (short === '8') [x, y] = saved; else if (!'=>'.includes(short)) return undefined;
      continue;
    }
    if (end === undefined) continue;
    if (mark || between) {
      if (mark === '?' && end === 'h' && /(^|;)(1049|47|1047)(;|$)/.test(given)) { for (let i = 0; i < ROWS; i++) rows[i] = blank(); x = y = 0; }
      else if (!'hlucqnpm'.includes(end)) return undefined;
      continue;
    }
    const numbers = given.split(';').map((n) => parseInt(n, 10)), first = numbers[0] || 1;
    if (end === 'm') {
      for (let i = 0; i < numbers.length; i++) {
        const n = numbers[i] || 0;
        if (n === 38 || n === 48 || n === 58) i += numbers[i + 1] === 5 ? 2 : numbers[i + 1] === 2 ? 4 : 0;
        else if (n === 2) dim = true; else if (n === 0 || n === 22) dim = false;
      }
    } else if (end === 'H' || end === 'f') { y = at(first - 1, ROWS); x = at((numbers[1] || 1) - 1, COLUMNS); }
    else if (end === 'G') x = at(first - 1, COLUMNS);
    else if (end === 'd') y = at(first - 1, ROWS);
    else if (end === 'A') y = at(y - first, ROWS); else if (end === 'B') y = at(y + first, ROWS);
    else if (end === 'C') x = at(x + first, COLUMNS); else if (end === 'D') x = at(x - first, COLUMNS);
    else if (end === 'K' || end === 'J') {
      const how = numbers[0] || 0, row = blank();
      for (let i = 0; i < COLUMNS; i++) if (how === 2 || (how === 0 ? i >= x : i <= x)) rows[y][i] = row[i];
      if (end === 'J') for (let i = 0; i < ROWS; i++) if (how >= 2 || (how === 0 ? i > y : i < y)) rows[i] = blank();
    } else if (end === 'r') { if (given && given !== `1;${ROWS}`) return undefined; x = y = 0; }
    else if (!'cnq'.includes(end)) return undefined;
  }
  return { rows, x, y };
}

/** Why no key may be given to Claude Code's prompt, or undefined when it is there, empty, with the cursor in it. */
export function promptBlocked(screen: Screen | undefined): string | undefined {
  if (!screen) return 'what its terminal shows cannot be followed';
  const { rows, x, y } = screen, ruled = (row?: (Cell | undefined)[]) => row?.[0]?.char === '─' && row[1]?.char === '─';
  if (rows[y][0]?.char !== '❯' || !ruled(rows[y - 1]) || !ruled(rows[y + 1])) return 'its terminal does not show an open prompt of one line';
  if (rows.slice(y + 2).some((row) => /esc to interrupt/i.test(row.map((cell) => cell?.char ?? '').join('')))) return 'it is in a turn';
  // A hint, such as Try "…", is dim; what somebody typed is not.
  return x === 2 && rows[y].slice(1).every((cell) => cell && (cell.dim || /\s/.test(cell.char))) ? undefined : 'its prompt is not empty';
}
