// Superseded (T2269 step D, docs/topics.md): a task, a fact or an answer is said to be overtaken by another. It stays
// readable and says so, and the bounded lines leave it out. Nothing is deleted or changed, nothing decides
// by itself that a text is overwritten, and it is undone the same way. The state is the newest event.
import type { Row, Store } from './storage.js';
import { check, id } from './errors.js';

interface Ref { entity: string; name: string; row: Row; type: 'task' | 'fact' | 'answer' }
function ref(s: Store, value: string): Ref {
  if (value.startsWith('fact:')) {
    const row = s.get('SELECT * FROM facts WHERE workspace_id=? AND key=?', s.ws, value.slice(5));
    check(row, `Fact not found: ${value.slice(5)}`, 3);
    return { entity: `F${row.id}`, name: value, row, type: 'fact' };
  }
  if (/^H\d+$/.test(value)) {
    const row = s.get('SELECT * FROM questions WHERE workspace_id=? AND id=?', s.ws, id(value, 'H'));
    check(row, `Question not found: ${value}`, 3);
    check(row.status === 'answered', `${value} is not an answer: it is ${row.status}`, 4);
    return { entity: `H${row.id}`, name: `H${row.id}`, row, type: 'answer' };
  }
  check(/^T\d+$/.test(value), `Name a task, a fact or an answer: T12, fact:KEY or H3, not ${value}`);
  const row = s.task(value);
  check(row.kind === 'work', `${value} is not a work task: a topic closes with its follow-ups`, 4);
  return { entity: `T${row.id}`, name: `T${row.id}`, row, type: 'task' };
}

const newest = "SELECT entity_id,action,detail FROM events WHERE workspace_id=? AND entity='superseded'";
const factIds = 'SELECT key,id,version FROM facts WHERE workspace_id=?';

function overtaker(target: string, factOf: (key: string) => Row | undefined, latest: (entity: string) => Row | undefined): string | undefined {
  const fact = target.startsWith('fact:') ? factOf(target.slice(5)) : undefined;
  if (target.startsWith('fact:') ? !fact : !/^[TH]\d+$/.test(target)) return undefined;
  const e = latest(fact ? `F${fact.id}` : `${target[0]}${id(target, target[0] as 'T' | 'H')}`);
  const said = e?.action === 'set' ? JSON.parse(String(e.detail)) as { by: string; version?: number } : undefined;
  if (!said || (fact && said.version !== fact.version)) return undefined;
  return said.by;
}

/** What overtook the target (T12, fact:KEY or H3), or undefined. A fact written again after it is said anew. */
export function supersededBy(s: Store, target: string): string | undefined {
  return overtaker(target, key => s.get(`${factIds} AND key=?`, s.ws, key), entity => s.get(`${newest} AND entity_id=? ORDER BY id DESC LIMIT 1`, s.ws, entity));
}

/** The same for many targets, from one read of each table: for a pass over the whole workspace. */
export function supersededIn(s: Store): (target: string) => string | undefined {
  const facts = new Map(s.all(factIds, s.ws).map(f => [String(f.key), f]));
  const latest = new Map(s.all(`${newest} ORDER BY id`, s.ws).map(e => [String(e.entity_id), e]));
  return target => overtaker(target, key => facts.get(key), entity => latest.get(entity));
}

/** A human's words: an answer, or a fact said to carry them. */
const words = (old: Ref): boolean => old.type === 'answer' || (old.type === 'fact' && Number(old.row.words) === 1);

// Its creator, the keeper of an open topic that holds it, or a human. A human's words are narrower: a fact
// that carries them only by its creator, an answer only by the role that relayed it; a human either.
function allowed(s: Store, old: Ref): void {
  const actor = s.requireActor();
  if (s.role(actor).kind === 'human') return;
  if (old.type === 'answer') {
    const e = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='question' AND entity_id=? AND action='answered' ORDER BY id DESC LIMIT 1", s.ws, old.entity);
    const relayer = e ? (JSON.parse(String(e.detail)) as { relayed_by?: string }).relayed_by : undefined;
    check(relayer === actor, `Only the role that relayed ${old.name}${relayer ? ` (${relayer})` : ''} or a human says it is superseded`, 3);
    return;
  }
  const creator = old.type === 'fact' ? s.get("SELECT actor FROM events WHERE workspace_id=? AND entity='fact' AND entity_id=? ORDER BY id LIMIT 1", s.ws, old.entity)?.actor : old.row.creator;
  if (creator === actor) return;
  const by = creator ? ` (${creator})` : '';
  check(!words(old), `Only the creator of ${old.name}${by} or a human says a human's words are superseded`, 3);
  // T2967 L5: a link the actor made itself is no keeping; only a human's or the creator's link counts.
  const keeper = s.get("SELECT 1 FROM topic_links l JOIN tasks t ON t.workspace_id=l.workspace_id AND t.id=l.topic_id WHERE l.workspace_id=? AND l.target=? AND l.status='linked' AND t.status='open' AND t.for_role=? AND (l.added_by=? OR l.added_by IN (SELECT name FROM roles WHERE workspace_id=? AND kind='human'))", s.ws, old.name, actor, creator ?? null, s.ws);
  check(keeper, `Only the creator of ${old.name}${by}, the keeper of an open topic that holds it, or a human says it is superseded`, 3);
}

// When a fact's text or an answer was written, as its place among the events; 0 when no event says.
const written = (s: Store, source: Ref): number => Number(s.get(source.type === 'answer'
  ? "SELECT max(id) AS id FROM events WHERE workspace_id=? AND entity='question' AND entity_id=? AND action='answered'"
  : "SELECT max(id) AS id FROM events WHERE workspace_id=? AND entity='fact' AND entity_id=?", s.ws, source.entity)?.id ?? 0);
/** A fact or an answer written after the words it overtakes. */
const newer = (s: Store, old: Ref, next: Ref): boolean => { const was = written(s, old); return next.type !== 'task' && was > 0 && written(s, next) > was; };

export function supersede(s: Store, target: string, options: { by?: string; undo?: boolean }): Row {
  return s.tx(() => {
    const old = ref(s, target), current = supersededBy(s, old.name);
    allowed(s, old);
    if (options.undo) {
      check(options.by === undefined, 'Use --by or --undo, not both');
      check(current, `${old.name} is not superseded`, 4);
      s.event('superseded', old.entity, 'undone', { target: old.name, by: current });
      return { id: old.name, superseded_by: null };
    }
    check(options.by !== undefined, `Say what overtook it: sassato supersede ${old.name} --by T…|fact:KEY|H… (or --undo)`);
    const next = ref(s, options.by!);
    check(next.entity !== old.entity, `${old.name} cannot supersede itself`, 4);
    check(!current, `${old.name} is already superseded by ${current}: undo that first`, 4);
    const further = supersededBy(s, next.name);
    check(!further, `${next.name} is itself superseded by ${further}: name that, or undo it first`, 4);
    check(next.type !== 'fact' || !next.row.expires_at || next.row.expires_at >= new Date().toISOString(), `${next.name} is expired`, 4);
    check(next.type !== 'task' || next.row.status !== 'dropped', `${next.name} is dropped`, 4);
    // A human's words give way only to a newer source.
    check(!words(old) || newer(s, old, next), `${old.name} carries a human's words: --by names a newer source, a fact or an answer written after it`, 4);
    s.event('superseded', old.entity, 'set', { target: old.name, by: next.name, ...(old.type === 'fact' ? { version: old.row.version } : {}) });
    return { id: old.name, superseded_by: next.name };
  });
}
