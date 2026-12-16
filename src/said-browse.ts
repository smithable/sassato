// 'said browse': the record of what was said, walked through in a terminal (T2069). It only reads. The list and
// what each entry led to come from the database; the state of a pull request is asked of gh beside the keys.
import { emitKeypressEvents, type Key } from 'node:readline';
import type { Row, Store } from './storage.js';
import { check } from './errors.js';
import { listSaid } from './said.js';
import { entryLinks, trail } from './said-links.js';
import { pullName, pullText, watchPull, type PullRef } from './pull-requests.js';

const REST_MS = 250;

export interface Item { ref: string; at: string; who: string; text: string; summary: string; row: Row }
export interface Detail { title: string; text: string; pulls: PullRef[]; led: (state: (name: string) => string) => string[] }
export interface View { filter: string; selected: number; open: boolean; scroll: number; quit: boolean }

export const firstView = (): View => ({ filter: '', selected: 0, open: false, scroll: 0, quit: false });

/** Newest first. */
export function browseItems(s: Store): Item[] {
  const rows = listSaid(s, { limit: Number.MAX_SAFE_INTEGER }).items as unknown as Row[];
  const links = new Map(s.all(`SELECT said_id,sum(kind<>'nothing') AS led,sum(kind='nothing') AS spare,sum(kind='task' AND ref='T'||(SELECT task_id FROM said WHERE id=said_id)) AS own
    FROM said_links WHERE workspace_id=? GROUP BY said_id`, s.ws).map(l => [Number(l.said_id), l]));
  return rows.reverse().map(row => {
    const at = String(row.said_at), words = String(row.text);
    if (row.source) return { ref: String(row.ref), at, who: String(row.by), text: words, summary: row.source === 'answer' ? `answer on ${row.task_id}` : `words on ${row.task_id}`, row };
    const l = links.get(Number(row.id)), count = Number(l?.led ?? 0) + (row.task_id && !Number(l?.own ?? 0) ? 1 : 0);
    const summary = row.source_label ? String(row.source_label) : count ? `${count} link${count === 1 ? '' : 's'}` : Number(l?.spare ?? 0) ? 'needs nothing' : 'nothing yet';
    return { ref: `#${row.id}`, at, who: String(row.relayed_by), text: words, summary, row };
  });
}

export function detailOf(s: Store, item: Item): Detail {
  const row = item.row, when = local(item.at, true);
  const found = row.source === 'answer' ? trail(s, [{ kind: 'question', ref: String(row.ref) }])
    : row.source === 'note' ? trail(s, [], [String(row.task_id)])
    : trail(s, entryLinks(s, Number(row.id)), row.task_id ? [String(row.task_id)] : []);
  const where = row.source === 'answer' ? `answered ${row.ref}, not through a chat` : row.source === 'note' ? `noted as a human's words by ${item.who} on ${row.task_id}`  : row.source_label ? `${row.source_label} in ${item.who}'s chat` : `said in ${item.who}'s chat`;
  return { title: `${item.ref} · ${when} · ${where}`, text: item.text, pulls: found.pulls, led: found.lines };
}

export function matching(items: Item[], filter: string): Item[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => { const hay = `${item.ref} ${item.who} ${item.text}`.toLowerCase(); return words.every(word => hay.includes(word)); });
}

/** The view after one key. `count` is how many entries the filter leaves, `page` how far a page key goes. */
export function press(view: View, input: string | undefined, key: Key, count: number, page: number): View {
  if (key.ctrl && (key.name === 'c' || key.name === 'd')) return { ...view, quit: true };
  const move: Record<string, number> = { up: -1, down: 1, pageup: -page, pagedown: page, home: -Infinity, end: Infinity };
  const step = move[key.name ?? ''];
  if (view.open) {
    if (key.name === 'escape' || input === 'q' || key.name === 'left') return { ...view, open: false, scroll: 0 };
    return step === undefined ? view : { ...view, scroll: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, view.scroll + step)) };
  }
  if (step !== undefined) return { ...view, selected: Math.max(0, Math.min(count - 1, view.selected + step)) };
  if (key.name === 'return' || key.name === 'right') return count ? { ...view, open: true, scroll: 0 } : view;
  if (key.name === 'escape') return view.filter ? { ...view, filter: '', selected: 0 } : { ...view, quit: true };
  if (key.name === 'backspace') return { ...view, filter: [...view.filter].slice(0, -1).join(''), selected: 0 };
  if (input && !key.ctrl && !key.meta && !/\p{Cc}/u.test(input)) return { ...view, filter: view.filter + input, selected: 0 };
  return view;
}

/** One line fit to print: nothing in it moves the cursor or hides text. */
const clean = (value: string) => value.replace(/\t/g, '  ').replace(/[\p{Cc}\p{Cf}]/gu, '');
const cut = (value: string, width: number) => { const chars = [...value]; return chars.length > width ? `${chars.slice(0, Math.max(0, width - 1)).join('')}…` : value; };

function wrap(value: string, width: number, indent: string): string[] {
  const room = Math.max(8, width - indent.length);
  return value.split(/\r\n|\r|\n/).flatMap(raw => {
    const out: string[] = [];
    const chars = [...clean(raw)];
    // An index, not a shortened copy: one long line must not take time that grows with its square.
    let from = 0;
    while (chars.length - from > room) {
      let at = from + room;
      while (at > from + room / 2 && chars[at] !== ' ') at--;
      if (chars[at] !== ' ' || at <= from + room / 2) at = from + room;
      out.push(chars.slice(from, at).join(''));
      from = chars[at] === ' ' ? at + 1 : at;
    }
    out.push(chars.slice(from).join(''));
    return out.map(part => `${indent}${part}`);
  });
}

function local(at: string, year = false): string {
  const d = new Date(at), two = (n: number) => String(n).padStart(2, '0');
  return `${year ? `${d.getFullYear()}-` : ''}${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function detailLines(detail: Detail, state: (name: string) => string, width: number): string[] {
  const led = detail.led(state);
  return [...wrap(detail.title, width, ''), ...wrap(detail.text, width, '  '),
    ...(led.length ? ['Led to:', ...led.flatMap(line => wrap(line, width, '  '))] : ['Nothing recorded from this yet.'])];
}

/** The screen as lines, and the view with its scroll kept inside what there is to scroll. */
export function screen(view: View, items: Item[], detail: Detail | undefined, state: (name: string) => string, width: number, height: number): { lines: string[]; view: View } {
  const body = detail ? detailLines(detail, state, width) : [];
  if (view.open && detail) {
    const room = Math.max(1, height - 1), scroll = Math.min(view.scroll, Math.max(0, body.length - room));
    return { lines: [...body.slice(scroll, scroll + room), cut(`↑↓ scroll · Esc back · ${Math.min(body.length, scroll + room)}/${body.length} lines`, width)], view: { ...view, scroll } };
  }
  const room = Math.max(1, Math.min(items.length || 1, Math.floor((height - 2) * 0.45)));
  const top = Math.max(0, Math.min(view.selected - Math.floor(room / 2), items.length - room));
  const list = items.slice(top, top + room).map((item, i) => {
    const mark = top + i === view.selected ? '>' : ' ', tail = `  ${item.summary}`;
    const head = cut(`${mark} ${item.ref.padEnd(7)} ${local(item.at)} ${clean(item.who).padEnd(8)} ${clean(item.text.replace(/\s+/g, ' '))}`, Math.max(20, width - [...tail].length));
    return cut(`${head}${' '.repeat(Math.max(0, width - [...head].length - [...tail].length))}${tail}`, width);
  });
  if (!items.length) list.push(view.filter ? '  Nothing matches.' : '  Nothing recorded.');
  const left = Math.max(0, height - list.length - 2);
  const below = body.length > left ? [...body.slice(0, Math.max(0, left - 1)), 'Enter shows the rest.'] : body;
  const head = cut(`said · ${items.length} inputs · filter: ${clean(view.filter)}_   ↑↓ walk · type to filter · Enter · Esc`, width);
  return { lines: [head, ...list, '─'.repeat(width), ...below.slice(0, left)], view };
}

export async function browseSaid(s: Store): Promise<void> {
  const input = process.stdin, output = process.stdout;
  check(input.isTTY && output.isTTY, "'said browse' needs a terminal; here use 'sassato said list', or 'sassato said show N' for one entry");
  const items = browseItems(s), wasRaw = input.isRaw;
  const states = new Map<string, string>();
  let view = firstView(), shown = matching(items, ''), current: { item: Item; detail: Detail } | undefined;
  let rest: NodeJS.Timeout | undefined, asking: (() => void) | undefined, over = false;
  const state = (name: string) => states.get(name) ?? '…';
  const restore = () => { input.setRawMode(wasRaw); output.write('\x1b[?7h\x1b[?25h\x1b[?1049l'); };
  await new Promise<void>((resolve, reject) => {
    const end = (error?: unknown) => {
      if (over) return;
      over = true;
      clearTimeout(rest); asking?.();
      input.off('keypress', onKey).off('end', onEnd); output.off('resize', draw);
      process.off('SIGINT', onEnd).off('SIGTERM', onEnd).off('SIGHUP', onEnd);
      restore(); input.pause();
      if (error) reject(error); else resolve();
    };
    const guard = (work: () => void) => { try { work(); } catch (error) { end(error); } };
    const paint = () => {
      const item = shown[view.selected];
      if (item !== current?.item) current = item && { item, detail: detailOf(s, item) };
      const next = screen(view, shown, current?.detail, state, output.columns || 80, output.rows || 24);
      view = next.view;
      output.write(`\x1b[H\x1b[2J${next.lines.join('\r\n')}`);
    };
    // One lookup at a time, and only for an entry the cursor has rested on.
    const ask = () => {
      const item = current?.item, pull = !over && !asking && current?.detail.pulls.find(ref => !states.has(pullName(ref)));
      if (!pull) return;
      asking = watchPull(pull, found => guard(() => {
        asking = undefined;
        if (over) return;
        states.set(pullName(pull), found ? pullText(found) : 'unknown');
        // Another entry under the cursor by now waits out its own rest.
        if (current?.item !== item) return draw();
        paint(); ask();
      }));
    };
    function draw() { guard(() => { paint(); clearTimeout(rest); rest = setTimeout(() => guard(ask), REST_MS); }); }
    function onKey(text: string | undefined, key: Key) {
      guard(() => {
        const before = view.filter;
        view = press(view, text, key ?? {}, shown.length, Math.max(1, (output.rows || 24) - 4));
        if (view.quit) return end();
        if (view.filter !== before) shown = matching(items, view.filter);
        draw();
      });
    }
    function onEnd() { end(); }
    guard(() => {
      emitKeypressEvents(input);
      input.setRawMode(true);
      output.write('\x1b[?1049h\x1b[?25l\x1b[?7l');
      input.on('keypress', onKey).on('end', onEnd); output.on('resize', draw);
      process.on('SIGINT', onEnd).on('SIGTERM', onEnd).on('SIGHUP', onEnd);
      input.resume();
      draw();
    });
  });
}
