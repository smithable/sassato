import type { Store } from './storage.js';
import { CHECKOUT_REBIND, listCheckouts } from './checkouts.js';
import { probeRepositoryIdentity } from './repository-identity.js';

/** Use the configured folder's unique registered checkout; otherwise retain the prior one. */
export function configuredCheckout(s: Store, role: string, previous: string): string | undefined {
  const directory = s.role(role).working_dir;
  if (typeof directory !== 'string') return previous;
  let root: string;
  try { root = probeRepositoryIdentity(directory).checkout_root; } catch { return; }
  const matches = listCheckouts(s).filter((checkout) => checkout.root === root);
  return matches.length === 1 ? matches[0].checkout_id : undefined;
}

/** A fresh start still needs a verified retirement; a configured start folder chooses its checkout. */
export function freshCheckout(s: Store, role: string): string | undefined {
  const e = s.get("SELECT id,detail FROM events WHERE workspace_id=? AND entity='supervisor-replace' AND entity_id=? AND action='retired' ORDER BY id DESC LIMIT 1", s.ws, role);
  if (!e) return;
  const id = JSON.parse(e.detail).checkout_id;
  if (typeof id !== 'string') return;
  const rebound = s.get(`SELECT json_extract(detail,'$.checkout') AS checkout FROM events
    WHERE workspace_id=? AND entity=? AND entity_id=? AND action='rebound' AND id>?
      AND json_extract(detail,'$.retirement')=? AND json_extract(detail,'$.previous_checkout')=?
    ORDER BY id DESC LIMIT 1`, s.ws, CHECKOUT_REBIND, role, e.id, e.id, id);
  return configuredCheckout(s, role, rebound?.checkout ?? id);
}
