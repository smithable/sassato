// Standalone, after npm run build: the web app's passkeys in a real Chrome, with its virtual authenticator.
// PLAYWRIGHT_CHANNEL and PLAYWRIGHT_MODULE as in question-review.browser.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initWorkspace } from '../dist/admin.js';
import { ServerState } from '../dist/server-state.js';
import { startServer } from '../dist/server.js';
import { verifiedBy } from '../dist/signed-writes.js';
import { Store } from '../dist/storage.js';
import { addTask, askHuman } from '../dist/tasks.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const dir = mkdtempSync(join(tmpdir(), 'sassato-browser-')), database = join(dir, 'state.db');
const s = new Store(database, undefined, { create: true });
initWorkspace(s, 'team', undefined, ['alice']);
s.actor = 'builder';
const { id: task } = addTask(s, { title: 'Release <b>four</b>' });
const { id: question } = askHuman(s, task, { question: 'Ship it?', options: ['Yes', 'No'], recommendation: 'Yes', command: 'sassato note T1 Shipped', forRole: 'alice' });
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address(), origin = `http://localhost:${port}`;
probe.close();
await once(probe, 'close');
const server = await startServer({ database, workspace: 'team', origin, port }), state = new ServerState(database);
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
try {
  const page = await browser.newPage(), problems = [];
  page.setDefaultTimeout(10_000);
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => { if (/Content Security Policy/.test(message.text())) problems.push(message.text()); });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });

  await page.goto(`${origin}/enrol#${state.invite('team', 'alice')}`);
  await page.fill('[name=label]', 'Laptop');
  await page.click('#enrol button');
  await page.waitForURL(`${origin}/login`);
  await page.click('#login');
  await page.waitForURL(`${origin}/`);
  console.log('registered and signed in');

  await page.goto(`${origin}/questions`);
  assert.equal(await page.locator('article h2').innerText(), `${question} · Release <b>four</b>`);
  assert.match(await page.locator('article').innerText(), /sassato note T1 Shipped/);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, 'questions.png'), fullPage: true });
  await page.check('input[name=choice][value="1"]');
  await page.fill('textarea[name=notes]', 'Friday');
  await page.click('form[data-action=answer] button');
  await page.getByText('No question or task waits for you.').waitFor();
  assert.equal(verifiedBy(s, question).valid, true);
  assert.equal(s.get('SELECT answer FROM questions').answer, '1: Yes\nFriday');
  console.log('answered');

  await page.goto(`${origin}/write`);
  await page.fill('form[data-action=message] [name=to]', 'builder');
  await page.fill('form[data-action=message] [name=body]', 'Good work');
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  await page.click('form[data-action=message] button');
  await page.locator('form[data-action=message] [role=status]', { hasText: /Cancelled/ }).waitFor();
  assert.equal(s.get('SELECT count(*) n FROM messages WHERE body=?', 'Good work').n, 0);
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
  await page.click('form[data-action=message] button');
  await page.locator('form[data-action=message] [role=status]', { hasText: /Done: M/ }).waitFor();
  console.log('wrote, and not without the person verified');

  await page.goto(`${origin}/access`);
  await page.fill('form[data-action=key-add] [name=role]', 'builder');
  await page.fill('form[data-action=key-add] [name=machine]', 'laptop');
  await page.click('form[data-action=key-add] button');
  assert.match(await page.locator('form[data-action=key-add] pre').innerText(), /^sas_[\w-]{43}\n[\s\S]*SASSATO_ROLE=builder/);
  await page.reload();
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, 'access.png'), fullPage: true });
  await page.goto(`${origin}/machines`);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, 'machines.png'), fullPage: true });
  await page.click('form[data-action=machine-stop] button');
  await page.getByText('Asked to stop (R1)').waitFor();
  assert.equal(s.get('SELECT role FROM stop_requests WHERE cleared_at IS NULL').role, 'builder');
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, 'stopped.png'), fullPage: true });
  await page.click('form[data-action=machine-resume] button');
  await page.locator('form[data-action=machine-stop]').waitFor();
  assert.equal(s.get('SELECT count(*) n FROM stop_requests WHERE cleared_at IS NULL').n, 0);
  await page.fill('form[data-action=machine-offline] [name=hours]', '0');
  await page.click('form[data-action=machine-offline] button');
  await page.getByText('It keeps no copy.').waitFor();
  console.log('stopped and resumed a machine');
  await page.goto(`${origin}/access`);
  await page.click('form[data-action=key-revoke] button');
  await page.getByText(/^revoked /).waitFor();
  await page.click('form[data-action=passkey-invite] button');
  assert.match(await page.locator('form[data-action=passkey-invite] pre').innerText(), new RegExp(`^${origin}/enrol#`));
  await page.click('#logout');
  await page.waitForURL(`${origin}/login`);
  assert.deepEqual(problems, []);
  console.log('keys, passkey link and sign-out');
} finally {
  await browser.close();
  state.close();
  s.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
}
