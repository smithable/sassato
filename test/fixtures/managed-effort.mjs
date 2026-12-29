import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { processIdentity } from '../../dist/coordination.js';
import { workerTokenHash } from '../../dist/managed-generation.js';
import { recordEffort } from '../../dist/task-effort.js';

export const fixtureCredentials = { generation: '1', token: 'synthetic-effort-fixture-token-00000000' };

// An inert generation of the local test process. No launcher or provider runs.
export function managedEffort(s, directory, role, effort) {
  const worker_id = randomUUID(), generation = 1, controller = randomUUID(), now = new Date().toISOString();
  const { model, provider } = s.role(role);
  s.run('INSERT INTO managed_controllers VALUES(?,?,?,?,?,?,?)', controller, s.ws, s.requireActor(), join(directory, controller), null, null, now);
  s.run(`INSERT INTO managed_workers(id,workspace_id,role,controller_id,generation,token_hash,state,provider,pid,process_start,configuration_digest,updated_at,context)
    VALUES(?,?,?,?,?,?,'running',?,?,?,?,?,?)`, worker_id, s.ws, role, controller, generation, workerTokenHash(fixtureCredentials.token), provider, process.pid,
    processIdentity(process.pid), '0'.repeat(64), now, JSON.stringify({ configuration: { model, provider } }));
  if (effort !== undefined) recordEffort(s, role, { worker_id, generation }, { effort, source: 'fixture' });
  return { worker_id, generation };
}
