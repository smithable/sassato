// Which generations the supervisor's lifecycle steps may act on (T2228 slice 3).
import type { Row, Store } from './storage.js';
import { workspaceSettings } from './workspace-settings.js';

export const FIXTURE = 'fixture-only';
/** A real provider, launched and replaced without a person at its terminal. */
export const SUPERVISED = 'supervised';

/**
 * A fixture generation, as before; a supervised one only for a role a human has put in real_roles, read now. A record
 * whose two kinds differ, or that names any other kind, is acted on by nobody here.
 */
export function allowedKind(s: Store, role: string, context: Row | undefined): boolean {
  const kind = context?.evidence_kind;
  if (kind !== context?.configuration?.evidence_kind) return false;
  return kind === FIXTURE || kind === SUPERVISED && !!workspaceSettings(s).real_roles?.includes(role);
}
