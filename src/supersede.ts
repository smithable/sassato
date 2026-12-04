// Superseded (T2269 step D, docs/topics.md): a task or a fact is said to be overtaken by another. It stays
// readable and says so, and the bounded lines leave it out. Nothing is deleted or changed, nothing decides
// by itself that a text is overwritten, and it is undone the same way. The state is the newest event.
import type { Row, Store } from './storage.js';
import { check, id } from './errors.js';

interface Ref { entity: string; name: string; row: Row; fact: boolean }
function ref(s: Store, value: string): Ref {
  if (value.startsWith('fact:')) {
    const row = s.get('SELECT * FROM facts WHERE workspace_id=? AND key=?', s.ws, value.slice(5));
    check(row, `Fact not found: ${value.slice(5)}`, 3);
    return { entity: `F${row.id}`, name: value, row, fact: true };
  }
  check(/^T\d+$/.test(value), `Name a task or a fact: T12 or fact:KEY, not ${value}`);
  const row = s.task(value);
  check(row.kind === 'work', `${value} is not a work task: a topic closes with its follow-ups`, 4);
  return { entity: `T${row.id}`, name: `T${row.id}`, row, fact: false };
}

const latest = (s: Store, entity: string): { by: string; version?: number } | undefined => {
  const e = s.get("SELECT action,detail FROM events WHERE workspace_id=? AND entity='superseded' AND entity_id=? ORDER BY id DESC LIMIT 1", s.ws, entity);
  return e?.action === 'set' ? JSON.parse(String(e.detail)) as { by: string; version?: number } : undefined;
};

/** What overtook the target (T12 or fact:KEY), or undefined. A fact written again after it is said anew. */
export function supersededBy(s: Store, target: string): string | undefined {
  const fact = target.startsWith('fact:') ? s.get('SELECT id,version FROM facts WHERE workspace_id=? AND key=?', s.ws, target.slice(5)) : undefined;
  if (target.startsWith('fact:') ? !fact : !/^T\d+$/.test(target)) return undefined;
  const said = latest(s, fact ? `F${fact.id}` : `T${id(target, 'T')}`);
  if (!said || (fact && said.version !== fact.version)) return undefined;
  return said.by;
}

// Its creator, the keeper of an open topic that holds it, or a human.
function allowed(s: Store, old: Ref): void {
  const actor = s.requireActor();
  if (s.role(actor).kind === 'human') return;
  const creator = old.fact ? s.get("SELECT actor FROM events WHERE workspace_id=? AND entity='fact' AND entity_id=? ORDER BY id LIMIT 1", s.ws, old.entity)?.actor : old.row.creator;
  if (creator === actor) return;
  const keeper = s.get("SELECT 1 FROM topic_links l JOIN tasks t ON t.workspace_id=l.workspace_id AND t.id=l.topic_id WHERE l.workspace_id=? AND l.target=? AND l.status='linked' AND t.status='open' AND t.for_role=?", s.ws, old.name, actor);
  check(keeper, `Only the creator of ${old.name}${creator ? ` (${creator})` : ''}, the keeper of an open topic that holds it, or a human says it is superseded`, 3);
}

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
    check(options.by !== undefined, `Say what overtook it: sassato supersede ${old.name} --by T…|fact:KEY (or --undo)`);
    const next = ref(s, options.by!);
    check(next.entity !== old.entity, `${old.name} cannot supersede itself`, 4);
    check(!current, `${old.name} is already superseded by ${current}: undo that first`, 4);
    const further = supersededBy(s, next.name);
    check(!further, `${next.name} is itself superseded by ${further}: name that, or undo it first`, 4);
    check(next.fact ? !next.row.expires_at || next.row.expires_at >= new Date().toISOString() : next.row.status !== 'dropped', `${next.name} is ${next.fact ? 'expired' : 'dropped'}`, 4);
    s.event('superseded', old.entity, 'set', { target: old.name, by: next.name, ...(old.fact ? { version: old.row.version } : {}) });
    return { id: old.name, superseded_by: next.name };
  });
}
