import { processIdentity } from './coordination.js';
import { Store } from './storage.js';
import { confirmUrgent } from './urgent-confirm.js';

// Internal entry point. Reload the persisted mail and keep using the originating role and generation.
async function main(path: string, workspace: string, actor: string, relay: string, messageId: string): Promise<void> {
  if (!path || !workspace || !actor || !/^M[1-9]\d*$/.test(messageId)) return;
  process.umask(0o077);
  const s = new Store(path, actor);
  try {
    s.use(workspace);
    s.relay = relay || null;
    s.authenticateManaged();
    const n = Number(messageId.slice(1));
    const mail = s.get('SELECT sender,created_at FROM messages WHERE workspace_id=? AND id=? AND sender=? AND urgent=1', s.ws, n, actor);
    if (!mail) return;
    const claimed = s.tx(() => {
      const sent = s.get("SELECT detail FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='sent'", s.ws, messageId);
      if (!sent || JSON.parse(sent.detail).no_confirm ||
          s.get("SELECT 1 FROM events WHERE workspace_id=? AND entity='message' AND entity_id=? AND action='confirmation-started'", s.ws, messageId)) return false;
      s.event('message', messageId, 'confirmation-started', {
        pid: process.pid, identity: processIdentity(process.pid), watcher: true,
      });
      return true;
    });
    if (!claimed) return;
    const recipients = s.all('SELECT recipient FROM receipts WHERE workspace_id=? AND message_id=? ORDER BY recipient', s.ws, n)
      .map(row => String(row.recipient));
    try {
      const confirmation = await confirmUrgent(s, { ...mail, id: messageId, recipients });
      s.event('message', messageId, 'confirmation-finished', { ...(confirmation ?? { skipped: true }), watcher: true });
    } catch (error) {
      // The send has already succeeded. Record a failed check when the originating role can still write.
      s.event('message', messageId, 'confirmation-finished', { failed: true, watcher: true });
      throw error;
    }
  } finally { s.close(); }
}

const [path, workspace, actor, relay, messageId] = process.argv.slice(2);
await main(path, workspace, actor, relay, messageId).catch(() => { process.exitCode = 1; });
