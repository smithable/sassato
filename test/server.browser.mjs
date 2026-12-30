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
import { proposeRule } from '../dist/rules.js';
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
const { id: second } = askHuman(s, task, { question: 'And the [notes](https://example.com/notes)?', options: ['Keep', 'Drop'], forRole: 'alice' });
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
  const card = page.locator(`#${question}`), other = page.locator(`#${second}`), status = card.locator('[role=status]');
  assert.equal(await card.locator('h2').innerText(), `${question} · Release <b>four</b>`);
  assert.match(await card.innerText(), /sassato note T1 Shipped/);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, 'questions.png'), fullPage: true });
  const button = (name, within = card) => within.getByRole('button', { name, exact: true });
  const focused = (locator) => locator.evaluate((node) => node === document.activeElement);
  const row = (id = question) => ({ ...s.get('SELECT status,answer FROM questions WHERE id=?', Number(id.slice(1))) });
  const waits = { status: 'pending', answer: null }, proofs = () => s.get("SELECT count(*) n FROM events WHERE entity='signed-write'").n;
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  /** Fields of the review, as the person reads them. */
  const read = (within = card) => within.locator('.review article').evaluate((node) => ({ heading: node.querySelector('h3').textContent, options: [...node.querySelectorAll('li')].map((li) => li.textContent),
    ...Object.fromEntries([...node.querySelectorAll('[data-field]')].map((each) => [each.dataset.field, each.textContent])) }));
  const review = async () => { await button('Review my answer').click(); await card.locator('.review h2').waitFor(); assert.ok(await focused(card.locator('.review h2')), 'the review is announced'); };

  assert.equal(await card.locator('[name=close]').isChecked(), false, 'closing is off at first');
  await other.locator('textarea').fill('A draft elsewhere');
  await button('Review my answer').click();
  await status.getByText(/Choose an option or write a note/).waitFor();
  await card.locator('input[name=choice][value="1"]').focus();
  await page.keyboard.press('Space');
  await card.locator('textarea').fill('Friday <i>at</i>\n  noon');
  await review();
  const seen = await read();
  assert.deepEqual(seen, { heading: `${question} · T1`, options: ['Yes', 'No'], title: 'Release <b>four</b>', asker: 'builder', question: 'Ship it?', recommendation: 'Yes', selection: 'Option 1',
    answer: '1: Yes\nFriday <i>at</i>\n  noon', command: 'sassato note T1 Shipped', close: 'T1 stays open' });
  assert.match(await card.locator('.review > p').innerText(), /as alice in team.*does not run the command/);
  assert.equal(await card.locator('textarea').isVisible(), false, 'nothing can be changed under the review');
  for (const [width, height] of [[320, 640], [640, 320], [1280, 720]]) {
    await page.setViewportSize({ width, height });
    await fits();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, `review-${width}.png`), fullPage: true });
  }
  await page.keyboard.press('Tab');
  assert.ok(await focused(button('Answer with my passkey')));

  await button('Go back and change it').click();
  await status.getByText(/Nothing was saved/).waitFor();
  assert.ok(await focused(status));
  assert.equal(await card.locator('textarea').inputValue(), 'Friday <i>at</i>\n  noon');
  await card.locator('textarea').fill('Friday');
  await card.locator('[name=close]').check();
  await review();
  assert.equal((await read()).close, 'T1 is closed');
  await button('Go back and change it').click();
  await card.locator('[name=close]').uncheck();
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  await review();
  await button('Answer with my passkey').click();
  await status.getByText(/Cancelled.*Nothing was saved/).waitFor();
  assert.deepEqual([row(), proofs()], [waits, 0]);
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
  console.log('reviewed, went back and cancelled');

  // Another question under the same choices: neither before the review nor after it.
  const ask = (words) => s.run('UPDATE questions SET question=? WHERE id=?', words, Number(question.slice(1)));
  ask('Ship it to everyone?');
  await button('Answer with my passkey').click();
  await status.getByText(/changed after you opened it.*Nothing was saved/).waitFor();
  await button('Review my answer').click();
  await status.getByText(/changed after you opened it.*Nothing was saved/).waitFor();
  assert.deepEqual([row(), proofs()], [waits, 0]);
  await button('Load the questions again').click();
  await card.getByText('Ship it to everyone?').waitFor();
  assert.equal(await card.locator('input[name=choice]:checked').count(), 0, 'a new question starts without an answer');
  assert.equal(await card.locator('textarea').inputValue(), '');
  console.log('refused what had changed');

  await card.locator('input[name=choice][value="1"]').check();
  await card.locator('textarea').fill('Friday');
  await other.locator('textarea').fill('A draft elsewhere');
  let saves = 0;
  // The save never arrives.
  await page.route('**/write/finish', (route) => { saves++; return route.abort(); });
  await review();
  await button('Answer with my passkey').click();
  await status.getByText(/did not reach the server.*Nothing was saved/).waitFor();
  assert.deepEqual([row(), proofs(), saves], [waits, 0, 1]);
  await page.unroute('**/write/finish');
  // It arrives, its reply does not, and at first the server cannot be asked either.
  await page.route('**/write/finish', async (route) => { saves++; await route.fetch(); return route.abort(); });
  await page.route('**/write/settle', (route) => route.abort());
  await review();
  const signed = await read();
  await button('Answer with my passkey').click();
  await status.getByText(/not certain whether your answer was saved/).waitFor();
  assert.equal(await button('Answer with my passkey').count() + await button('Go back and change it').count(), 0, 'no second try before it is known');
  await button('Check whether it was saved').click();
  await status.getByText(/not certain whether your answer was saved/).waitFor();
  await page.unroute('**/write/settle');
  await button('Check whether it was saved').click();
  await status.getByText(`Your answer to ${question} is saved and signed.`).waitFor();
  assert.ok(await focused(status));
  await page.unroute('**/write/finish');
  assert.deepEqual([row(), proofs(), saves], [{ status: 'answered', answer: '1: Yes\nFriday' }, 1, 2]);
  assert.equal(verifiedBy(s, question).valid, true);
  const decision = JSON.parse(JSON.parse(s.get("SELECT detail FROM events WHERE entity='signed-write'").detail).payload).at(-1);
  assert.deepEqual([signed.title, signed.asker, signed.question, signed.options, signed.recommendation, signed.command, signed.answer],
    [decision.title, decision.asked_by, decision.question, decision.options, decision.recommendation, decision.command, decision.answer], 'what was read is what was signed');
  assert.equal(s.get("SELECT count(*) n FROM events WHERE entity='question' AND action='answered'").n, 1);
  assert.equal(s.get("SELECT count(*) n FROM messages WHERE body LIKE '%answered by alice%'").n, 1, 'one notice');
  assert.equal(await other.locator('textarea').inputValue(), 'A draft elsewhere');
  await button('Review my answer', other).click();
  await button('Answer with my passkey', other).waitFor();
  assert.equal((await read(other)).question, 'And the [notes](https://example.com/notes)?', 'the exact words, a link with its address');
  await button('Answer with my passkey', other).click();
  await other.getByText(/is saved and signed/).waitFor();
  await other.getByRole('link', { name: 'Show what still waits for you' }).click();
  await page.getByText('No question or task waits for you.').waitFor();
  console.log('answered once, also when the reply was lost');

  // A 200 that cannot be read, or that does not say it plainly, is neither a yes nor a no.
  const { id: third } = askHuman(s, task, { question: 'Tell the team?', options: ['Yes', 'No'], forRole: 'alice' });
  const { id: fourth } = askHuman(s, task, { question: 'Tell everyone?', options: ['Yes', 'No'], forRole: 'alice' });
  await page.goto(`${origin}/questions`);
  const garbled = (body) => (route) => route.fulfill({ status: 200, contentType: 'application/json', body });
  const answer = async (within) => {
    await within.locator('input[name=choice][value="1"]').check();
    await button('Review my answer', within).click();
    await button('Answer with my passkey', within).click();
  };
  const unsure = (within) => within.locator('[role=status]').getByText(/not certain whether your answer was saved/).waitFor();
  const thirdCard = page.locator(`#${third}`), fourthCard = page.locator(`#${fourth}`);
  // Saved, but the reply is cut off, and so are the first replies about it.
  await page.route('**/write/finish', async (route) => { await route.fetch(); return garbled('{"id":"H')(route); });
  await page.route('**/write/settle', garbled('{"saved":fal'));
  await answer(thirdCard);
  await unsure(thirdCard);
  assert.equal(row(third).status, 'answered');
  for (const body of ['', 'null', '{}', '{"saved":"no"}', '{"saved":0}']) {
    await page.unroute('**/write/settle');
    await page.route('**/write/settle', garbled(body));
    await button('Check whether it was saved', thirdCard).click();
    await unsure(thirdCard);
  }
  await page.unroute('**/write/settle');
  await button('Check whether it was saved', thirdCard).click();
  await thirdCard.getByText(/is saved and signed/).waitFor();
  // Not saved, though the reply is a 200: it is not taken for a save without the question's number and proof.
  for (const body of ['{}', `{"id":"${fourth}"}`, `{"id":"${third}","proof":"E1"}`]) {
    await page.unroute('**/write/finish');
    await page.route('**/write/finish', garbled(body));
    await answer(fourthCard);
    await fourthCard.locator('[role=status]').getByText(/did not answer as expected.*Nothing was saved/).waitFor();
    assert.deepEqual(row(fourth), waits);
  }
  await page.unroute('**/write/finish');
  await answer(fourthCard);
  await fourthCard.getByText(/is saved and signed/).waitFor();
  console.log('claimed neither a save nor its absence from a reply it could not read');

  // Any answer to a rule proposal closes its task, and the review says so before it is signed.
  const { question_id: rule, task_id: ruleTask } = proposeRule(s, 'team.lunch', 'Lunch is at noon', { forHuman: 'alice' });
  await page.goto(`${origin}/questions`);
  const proposal = page.locator(`#${rule}`);
  await proposal.locator('input[name=choice][value="2"]').check();
  assert.equal(await proposal.locator('[name=close]').count(), 0, 'no choice where there is none');
  assert.match(await proposal.innerText(), new RegExp(`either answer closes ${ruleTask}`));
  await button('Review my answer', proposal).click();
  await button('Answer with my passkey', proposal).waitFor();
  assert.equal((await read(proposal)).close, `${ruleTask} is closed, as always when a rule proposal is answered`);
  await button('Answer with my passkey', proposal).click();
  await proposal.getByText(/is saved and signed/).waitFor();
  assert.equal(s.task(ruleTask).status, 'done');
  console.log('told that a rule proposal closes its task');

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
