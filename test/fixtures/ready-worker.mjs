// Disposable worker for the exit proof. The parent closes IPC after the retirement check.
import { Store } from '../../dist/storage.js';
import { readySupervised } from '../../dist/supervised.js';

process.channel.ref();
process.once('message', ({ db, managedCredentials, report, version }) => {
  const s = new Store(db, 'builder', { managedCredentials });
  try {
    s.use('demo');
    process.send(readySupervised(s, report, version));
  } catch (error) {
    process.send({ error: error.message });
  } finally {
    s.close();
  }
});
process.on('disconnect', () => process.exit(0));
