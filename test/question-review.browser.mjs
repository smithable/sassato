// Standalone, after npm run build. Point PLAYWRIGHT_MODULE at an existing Playwright
// index.mjs. No install, listener, viewer, live database or browser credentials.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initWorkspace } from '../dist/admin.js';
import { Store } from '../dist/storage.js';
import { addTask, askHuman, answerQuestion, InvisibleReviewText, syntheticPageAnswerBatch } from '../dist/tasks.js';
import { disposable } from './fixtures/durable-answers.mjs';
import { fixtureService, saveRequest } from './fixtures/save-request.mjs';
import { parseCommand } from './fixtures/command-status.mjs';
import { assertion, credential } from './fixtures/page-proof.mjs';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const file = name => readFileSync(new URL('../web/' + name, import.meta.url), 'utf8');
// The page is offline, so the card's module goes in front of the component instead of being imported.
const source = kind => kind === 'mjs' ? file('review-card.mjs') + file('question-review.mjs').replace(/^import .*$/m, '') : file('question-review.' + kind);
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
try {
  for (const scenario of ['deadline', 'closed', 'lost', 'late-save', 'late-check']) {
    await adapterReview(scenario);
    console.log('adapter', scenario, 'passed');
  }
  await outcomes();
  console.log('command outcomes passed');
  for (const scenario of ['lost', 'uncommitted', 'late', 'stale', 'chat', 'expired', 'failed', 'invisible']) {
    const store = new Store(':memory:');
    const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 800 } });
    try {
      await exercise(store, page, scenario);
      console.log(scenario, 'passed');
    } finally {
      store.close();
      await page.close();
    }
  }
} finally {
  await browser.close();
}

// The older in-memory harness uses a separate store per page.
function memoryScope(challenge) {
  return createHash('sha256').update('memory.' + challenge).digest('base64url');
}

async function exercise(store, page, scenario) {
  const unexpected = [];
  page.on('request', req => unexpected.push(req.url()));
  page.on('pageerror', err => unexpected.push(err.message));
  page.setDefaultTimeout(5000);
  initWorkspace(store, 'synthetic', undefined, ['alice']);
  store.actor = 'builder';
  function card(title, question, options, command = null) {
    const task = addTask(store, { title });
    const recommendation = options[0] ?? null;
    const { id } = askHuman(store, task.id, { question, options, forRole: 'alice',
      command: command ?? undefined, recommendation: recommendation ?? undefined });
    return { id, task: Number(task.id.slice(1)), title, question, options, command, recommendation, commandStatus: command ? 'available' : null, prior: null };
  }
  const map = card('Map', 'Which edition?', ['Spring', 'Summer'], 'sas role set builder --model map');
  const trail = card('Trail', 'Which <sign> & route?', ['Fern', 'Pond', 'Moss & lichen'], 'sas role set reviewer --model trail');
  const guide = card('Guide', 'Any notes?', []);
  const other = card('Hours', 'Opening time?', []);
  let now = Date.UTC(2031, 3, 10, 12, 34, 56), saves = 0;
  const checks = [];
  let checkFault, delayed;
  const batch = syntheticPageAnswerBatch(store, credential, () => now);
  const proof = challenge => store.get("SELECT id, detail FROM events WHERE workspace_id=? AND entity='page-answer-proof' AND entity_id=?", store.ws, challenge);
  let attempt;
  await page.exposeFunction('beginReview', inputs => {
    try {
      attempt = batch.begin(inputs);
      // These older memory-only cases have no page attempts. Adapt their signed
      // command and historical success flag to the explicit outcome field.
      for (const row of attempt.display) {
        row.commandStatus = !row.command ? null : row.commandRan ? 'completed' :
          parseCommand(row.command) ? 'available' : 'unsupported';
      }
      return { ...attempt, handle: attempt.challenge, scope: memoryScope(attempt.challenge) };
    } catch (error) {
      if (error instanceof InvisibleReviewText) return { invisibleQuestion: error.questionId, fixed: error.fixed };
      throw Error('Review unavailable');
    }
  });
  await page.exposeFunction('saveReview', challenge => {
    saves++;
    if (scenario === 'uncommitted' || scenario === 'late') {
      // The one submission is either dropped or delivered later, before expiry.
      const signed = assertion(challenge);
      if (scenario === 'late') delayed = () => batch.save(challenge, signed);
      throw Error('Simulated transport interruption');
    }
    try {
      batch.save(challenge, assertion(challenge, scenario === 'failed' ? { flags: 1 } : {}));
    } catch (error) {
      if (error instanceof InvisibleReviewText) return { state: 'refused', scope: memoryScope(challenge), reason: 'invisible', invisibleQuestion: error.questionId, fixed: error.fixed };
      assert.match(error.message, /changed|cannot be answered|expired|verification|withheld/);
      return { state: 'refused', scope: memoryScope(challenge) };
    }
    if (scenario === 'lost' && saves === 1) throw Error('Simulated lost response');
    return { state: 'committed', scope: memoryScope(challenge) };
  });
  await page.exposeFunction('checkReview', challenge => {
    checks.push(challenge);
    if (checkFault === 'offline') throw Error('Check unavailable');
    if (checkFault === 'wrong') return { scope: memoryScope('wrong'), state: 'committed' };
    if (checkFault === 'unknown' || challenge !== attempt.challenge) return { state: 'unknown' };
    const scope = memoryScope(challenge);
    const receipt = proof(challenge);
    if (!receipt) return { scope, state: now >= attempt.expires ? 'uncommitted' : 'pending' };
    const events = store.all(`SELECT entity_id,detail FROM events WHERE workspace_id=? AND entity='question'
      AND action='answered' AND json_extract(detail,'$.page_proof')=? ORDER BY id`, store.ws, receipt.id);
    const matches = events.length === attempt.display.length && events.every((event, i) => {
      const row = attempt.display[i], detail = JSON.parse(event.detail);
      return event.entity_id === row.id && detail.answer === row.answer && detail.command_tick === row.commandTick;
    });
    return { scope, state: matches ? 'committed' : 'unknown' };
  });
  await page.setContent('<!doctype html><html lang="en"><title>Offline questions</title><main class="questions"></main></html>');
  await page.addStyleTag({ content: source('css') });
  await page.addScriptTag({ type: 'module', content: source('mjs') + '\nwindow.mountQuestions = mountQuestions;' });
  await page.waitForFunction(() => !!window.mountQuestions);
  await page.evaluate(rows => window.mountQuestions(document.querySelector('main'), rows, {
    begin: window.beginReview, save: window.saveReview, check: window.checkReview,
  }), [guide, trail, other, map, { id: 'H999', withheld: true, title: 'hidden fixture', question: 'hidden fixture' }]);
  const find = s => page.locator(s);
  const button = name => page.getByRole('button', { name, exact: true });
  const draft = row => find('fieldset[data-id="' + row.id + '"]');
  const status = page.getByRole('status');
  const focus = async locator => assert.equal(await locator.evaluate(el => el === document.activeElement), true);
  const fit = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const review = async () => {
    await button('Review selected answers').click();
    await find('section h2').waitFor();
    await focus(find('section h2'));
    assert.equal(await find('section time').getAttribute('datetime'), new Date(attempt.expires).toISOString());
    const expected = await page.evaluate(expires => new Date(expires).toLocaleString(), attempt.expires);
    assert.equal(await find('section time').evaluate(el => el.parentElement.textContent), 'Review expires at ' + expected);
    await fit();
  };
  const dom = () => find('article').evaluateAll(cards => cards.map(c => ({
    id: c.dataset.id, heading: c.querySelector('h3').textContent,
    options: [...c.querySelectorAll('li')].map(li => li.textContent),
    ...Object.fromEntries([...c.querySelectorAll('[data-field]')].map(f => [f.dataset.field, f.textContent])),
  })));
  function compare(challenge, rendered) {
    const { payload } = JSON.parse(proof(challenge).detail);
    assert.equal(createHash('sha256').update(payload).digest('base64url'), challenge);
    const bound = JSON.parse(payload).at(-1);
    assert.deepEqual(rendered, bound.map(([id,, task, title,, question,, options, prior,,, recommendation, command,, ran, choice, option, notes, tick], i) => ({
      id, heading: (i + 1) + '. ' + id + ' · T' + task, title, question, options,
      ...(prior === null ? {} : { prior }), ...(recommendation === null ? {} : { recommendation }),
      selection: choice === null ? 'Notes only' : 'Option ' + choice,
      answer: [choice === null ? '' : choice + ': ' + option, notes].filter(Boolean).join('\n'),
      ...(command === null ? {} : { command, consent: ran ? 'Already run' : tick ? 'Approval ticked' : 'No approval' }),
    })));
  }
  assert.equal(await find(':checked').count(), 0);
  assert.equal(await page.getByText('hidden fixture').count(), 0);
  await page.keyboard.press('Tab');
  await focus(draft(guide).locator('textarea'));
  const long = '<b>Quiet</b>\n' + 'wildflower'.repeat(60);
  await page.keyboard.insertText(long);
  await draft(other).locator('textarea').fill('Unrelated');
  await draft(map).getByRole('radio').first().check();
  await draft(trail).getByRole('radio').first().focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await draft(trail).locator('textarea').fill('Two\nlines');
  await draft(trail).getByRole('checkbox', { name: /approve/ }).check();
  assert.equal(await draft(map).getByRole('checkbox', { name: /approve/ }).isChecked(), false);
  for (const row of [map, trail, guide]) await draft(row).locator('.include').check();
  if (scenario === 'invisible') {
    for (const mark of ['👩\u200d🔬', '\u00ad', '\u0007']) {
      const note = 'fictional' + mark + 'note';
      await draft(trail).locator('textarea').fill(note);
      await button('Review selected answers').click();
      await page.waitForFunction(() => document.activeElement.getAttribute('role') === 'status');
      await page.getByText(/Edit your notes for/).waitFor();
      await focus(status);
      const message = await status.textContent();
      assert.ok(message.startsWith('Edit your notes for ' + trail.id));
      assert.match(message, /control characters.*Windows carriage returns.*soft hyphens.*joiners in emoji/);
      assert.doesNotMatch(message, /fictional|ask the question again/);
      assert.equal(await draft(trail).locator('textarea').inputValue(), note);
      assert.equal(await find('article').count(), 0);
    }
    await draft(trail).locator('textarea').fill('Two\nlines');
    const change = value => store.run('UPDATE questions SET recommendation=? WHERE id=?', value, Number(trail.id.slice(1)));
    change('hidden\r\nfixture');
    await button('Review selected answers').click();
    await page.getByText(/ask the question again/).waitFor();
    assert.doesNotMatch(await status.textContent(), /hidden|fixture|Edit your notes/);
    change('token: hidden\u00adfixture');
    await button('Review selected answers').click();
    await page.getByText(/Review unavailable/).waitFor();
    assert.doesNotMatch(await status.textContent(), /hidden|fixture|H\d|control characters/);
    change(trail.recommendation);
    await review();
    change('hidden\u00adfixture');
    await button('Save with one simulated verification').click();
    await page.getByText(/ask the question again/).waitFor();
    await focus(status);
    assert.ok((await status.textContent()).startsWith(trail.id + ' contains text you cannot edit here.'));
    assert.doesNotMatch(await find('main').textContent(), /hidden|\u00ad|\u200d/);
    assert.equal(proof(attempt.challenge), undefined);
    assert.equal(saves, 1);
    assert.deepEqual(unexpected, []);
    return;
  }
  await review();
  const frozen = await dom();
  assert.deepEqual(frozen.map(r => r.id), [guide.id, trail.id, map.id]);
  assert.equal(frozen[0].answer, long);
  assert.equal(frozen[1].answer, '3: Moss & lichen\nTwo\nlines');
  assert.equal(await find('article sign,article b').count(), 0);
  if (scenario === 'lost') {
    for (const [width, height] of [[320, 640], [640, 320], [360, 780]]) {
      await page.setViewportSize({ width, height });
      await fit();
    }
    await page.evaluate(() => document.body.style.zoom = '200%');
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).zoom), '2');
    await fit();
    await page.evaluate(() => document.body.style.zoom = '');
    await page.keyboard.press('Tab');
    await focus(button('Save with one simulated verification'));
    await draft(guide).locator('textarea').fill('Edit after review');
    assert.deepEqual(await dom(), frozen);
  }
  if (scenario === 'expired') now = attempt.expires;
  if (scenario === 'stale') store.run('UPDATE questions SET options=? WHERE id=?', JSON.stringify([...trail.options].reverse()), Number(trail.id.slice(1)));
  if (scenario === 'chat') {
    store.actor = 'alice';
    answerQuestion(store, trail.id, 'From chat', { relayedBy: 'builder' });
    store.actor = 'builder';
  }
  const save = button('Save with one simulated verification');
  await save.focus();
  await page.keyboard.press('Enter');
  const challenge = attempt.challenge;
  if (scenario === 'uncommitted' || scenario === 'late') {
    const check = button('Check saved answers');
    await check.waitFor();
    await draft(guide).locator('textarea').fill('Edited during uncertainty');
    const approval = draft(trail).getByRole('checkbox', { name: /approve/ });
    async function uncertain(fault) {
      checkFault = fault;
      await check.click();
      await page.getByText(/Check again before retrying/).waitFor();
      await page.waitForFunction(() => document.activeElement.getAttribute('role') === 'status');
      assert.equal(await check.isEnabled(), true);
      assert.equal(await button('Review selected answers').isDisabled(), true);
      assert.equal(await button('Back to drafts').isDisabled(), true);
      assert.equal(await approval.isChecked(), true);
      assert.deepEqual(await dom(), frozen);
      assert.equal(saves, 1);
    }
    now = attempt.expires - 1;
    await uncertain(); // no proof yet, but the original request can still commit
    if (delayed) delayed();
    now = attempt.expires + 1;
    await uncertain('offline');
    await uncertain('wrong');
    await uncertain('unknown');
    checkFault = undefined;
    await check.click();
    await check.waitFor({ state: 'detached' });
    await focus(status);
    assert.deepEqual(checks, Array(5).fill(challenge));
    assert.equal(saves, 1);
    assert.equal(await draft(guide).locator('textarea').inputValue(), 'Edited during uncertainty');
    if (scenario === 'late') {
      assert.match(await status.textContent(), /Saved 3 answers/);
      compare(challenge, frozen);
      assert.equal(store.get("SELECT count(*) n FROM events WHERE entity='question' AND action='answered'").n, 3);
    } else {
      assert.match(await status.textContent(), /Nothing saved/);
      assert.equal(proof(challenge), undefined);
      assert.equal(store.get('SELECT count(*) n FROM questions WHERE answer IS NOT NULL').n, 0);
      assert.equal(await find('.include:checked').count(), 3);
      assert.equal(await draft(trail).locator('textarea').inputValue(), 'Two\nlines');
      assert.equal(await draft(trail).getByRole('radio').nth(2).isChecked(), true);
      assert.equal(await approval.isChecked(), false);
      await review();
      assert.notEqual(attempt.challenge, challenge);
      assert.equal((await dom())[1].consent, 'No approval');
      await button('Back to drafts').click();
      await approval.check();
      await review();
      assert.equal((await dom())[1].consent, 'Approval ticked');
      assert.equal(saves, 1);
    }
  } else if (scenario === 'lost') {
    await page.getByText(/Outcome unknown/).waitFor();
    await focus(status);
    assert.equal(await button('Review selected answers').isDisabled(), true);
    await button('Check saved answers').click();
    await page.getByText(/Saved 3 answers/).waitFor();
    await focus(status);
    assert.equal(saves, 1);
    assert.deepEqual(checks, [challenge]);
    compare(challenge, frozen);
    assert.equal(store.get("SELECT count(*) n FROM events WHERE entity='question' AND action='answered'").n, 3);
    assert.equal(await draft(guide).locator('textarea').inputValue(), 'Edit after review');
    await review();
    const corrected = await dom();
    assert.equal(corrected[0].prior, long);
    assert.equal(corrected.length, 1);
    await save.click();
    await page.getByText(/Saved 1 answer/).waitFor();
    compare(attempt.challenge, corrected);
    assert.equal(saves, 2);
  } else {
    await page.getByText(/Save refused/).waitFor();
    await focus(status);
    assert.equal(proof(challenge), undefined);
    assert.deepEqual(store.all('SELECT answer FROM questions ORDER BY id').map(q => q.answer),
      [null, scenario === 'chat' ? 'From chat' : null, null, null]);
    assert.equal(await draft(guide).locator('textarea').inputValue(), long);
    assert.equal(await find('.include:checked').count(), 3);
    if (scenario === 'stale') {
      await button('Review selected answers').click();
      await page.getByText(/Question changed/).waitFor();
      assert.equal(await save.count(), 0);
    }
  }
  assert.equal(await status.getAttribute('aria-live'), 'polite');
  assert.equal(await draft(other).locator('textarea').inputValue(), 'Unrelated');
  assert.equal(store.get('SELECT COUNT(*) n FROM relay_actions').n, 0);
  assert.deepEqual(unexpected, []);
}

async function outcomes() {
  const page = await browser.newPage({ offline: true, viewport: { width: 375, height: 812 } });
  let cleanup;
  try {
    page.setDefaultTimeout(5000);
    const db = disposable({ after(fn) { cleanup = fn; } });
    const batch = db.connect(), s = batch.s;
    batch.upgrade();
    batch.seedKey();
    batch.enable();
    const lines = ['sas role set builder --model one', 'sas role set reviewer --model two', 'unsupported example'];
    const inputs = lines.map((command, i) => {
      const task = addTask(s, { title: 'Card ' + i });
      const question = askHuman(s, task.id, { question: 'Choose ' + i, forRole: 'alice', options: ['First'], command }).id;
      return { question, choice: 1, commandTick: i < 2 };
    });
    const initial = batch.begin(inputs);
    const { proof } = batch.save(initial.challenge, inputs, assertion(initial.challenge));
    for (const [i, code] of [0, null].entries()) {
      s.run(`INSERT INTO fixture_page_actions(ws,human,question,command,proof,relay,exit_code)
        VALUES(?,?,?,?,?,?,?)`, s.ws, 'alice', inputs[i].question, JSON.stringify(parseCommand(lines[i]).argv), proof, 'reviewer', code);
    }
    const rows = batch.begin(inputs.map(({ question }) => ({ question, notes: 'Draft' }))).display;
    let selected;
    await page.exposeFunction('beginReview', items => {
      selected = items;
      const review = batch.begin(items);
      return { ...review, handle: review.challenge, scope: memoryScope(review.challenge) };
    });
    await page.exposeFunction('saveReview', challenge => {
      batch.save(challenge, selected, assertion(challenge));
      return { state: 'committed', scope: memoryScope(challenge) };
    });
    await page.setContent('<!doctype html><main class="questions"></main>');
    await page.addStyleTag({ content: source('css') });
    await page.addScriptTag({ type: 'module', content: source('mjs') + '\nwindow.mountQuestions = mountQuestions;' });
    await page.waitForFunction(() => !!window.mountQuestions);
    await page.evaluate(cards => window.mountQuestions(document.querySelector('main'), cards, {
      begin: window.beginReview, save: window.saveReview,
    }), rows);
    const labels = [/Already run/, /Outcome unknown/, /Command not supported/];
    for (const [i, label] of labels.entries()) {
      const card = page.locator('fieldset').nth(i);
      await card.getByText(label).waitFor();
      await card.getByRole('radio').check();
      assert.equal(await card.getByRole('checkbox', { name: /approve/ }).count(), 0);
      await card.locator('textarea').fill('Correction ' + i);
      await card.locator('.include').check();
    }
    await page.getByText('Review selected answers').click();
    for (const [i, label] of labels.entries()) await page.locator('article').nth(i).getByText(label).waitFor();
    assert.deepEqual(selected.map(item => item.commandTick), [false, false, false]);
    await page.getByText('Save with one simulated verification').click();
    await page.getByText(/Saved 3 answers/).waitFor();
    assert.deepEqual(s.all('SELECT exit_code FROM fixture_page_actions ORDER BY id').map(r => r.exit_code), [0, null]);
  } finally {
    cleanup?.();
    await page.close();
  }
}

// Pass actual adapter responses to the unmounted component, without a listener.
async function adapterReview(scenario) {
  const page = await browser.newPage({ offline: true });
  let cleanup;
  try {
    page.setDefaultTimeout(5000);
    const db = disposable({ after(fn) { cleanup = fn; } });
    db.clock.now = Date.now();
    await page.clock.install({ time: db.clock.now });
    const admin = db.connect(), s = admin.s;
    admin.upgrade();
    admin.seedKey();
    admin.enable();
    const task = addTask(db.seed, { title: 'Choose a map' });
    const question = askHuman(db.seed, task.id, { question: 'Map?', forRole: 'alice', options: ['First'] }).id;
    const service = fixtureService(db, admin);
    const cap = service.authorizedGet(), unrelated = service.authorizedGet();
    const requests = [];
    function post(path, data, token = cap) {
      const body = Buffer.from(JSON.stringify(data));
      const raw = ['Host', 'localhost:8300', 'Origin', 'http://localhost:8300', 'Sec-Fetch-Site', 'same-origin',
        'Content-Type', 'application/json', 'Content-Length', String(body.length), 'X-Questions-Page', token];
      requests.push(path);
      return saveRequest('POST', '/questions/save' + path, raw, [body], service).body;
    }
    const items = [{ question, notes: 'Draft' }];
    const first = post('/begin', { inputs: items });
    const cards = first.display;
    await page.exposeFunction('beginReview', inputs => post('/begin', { inputs }));
    const held = Promise.withResolvers(), arrived = Promise.withResolvers();
    async function delay(reply) {
      arrived.resolve();
      await held.promise;
      return reply;
    }
    await page.exposeFunction('saveReview', (handle, inputs) => {
      if (scenario === 'closed') throw Error('Dropped before delivery');
      const reply = post('', { handle, inputs, assertion: assertion(handle) });
      if (reply.state !== 'committed') return reply;
      if (scenario === 'late-save') return delay(reply);
      throw Error('Lost Save response');
    });
    await page.exposeFunction('checkReview', handle => {
      if (scenario === 'deadline' && !requests.includes('/check')) {
        // A genuine closed receipt for an earlier attempt on this page.
        const stale = post('/check', { handle: first.handle });
        assert.equal(stale.state, 'uncommitted');
        return stale;
      }
      const reply = post('/check', { handle }, scenario === 'deadline' ? unrelated : cap);
      return scenario === 'late-check' ? delay(reply) : reply;
    });
    await page.setContent('<!doctype html><main class="questions"></main>');
    await page.addScriptTag({ type: 'module', content: source('mjs') + '\nwindow.mountQuestions = mountQuestions;' });
    await page.waitForFunction(() => !!window.mountQuestions);
    await page.evaluate(rows => window.mountQuestions(document.querySelector('main'), rows, {
      begin: window.beginReview, save: window.saveReview, check: window.checkReview,
    }), cards);
    const notes = page.locator('textarea'), status = page.getByRole('status');
    const begin = page.getByText('Review selected answers');
    const save = page.getByText('Save with one simulated verification');
    await page.locator('.include').check();
    const check = page.getByText('Check saved answers', { exact: true });
    if (scenario !== 'deadline') {
      await notes.fill('Original');
      await begin.click();
      await save.click();
      if (scenario === 'closed') {
        await check.click();
        await status.getByText(/Check again/).waitFor();
        db.clock.now += 300000; // server closes before the client deadline
        await check.click();
        await status.getByText(/Nothing saved/).waitFor();
        assert.equal(await begin.isEnabled(), true);
        assert.equal(await notes.inputValue(), 'Original');
        await begin.click();
        await save.waitFor();
        assert.equal(requests.filter(path => path === '').length, 0);
        return;
      }
      if (scenario !== 'late-save') await check.click();
      if (scenario.startsWith('late-')) {
        await arrived.promise;
        await page.clock.fastForward(300001);
        await status.getByText(/Copy any notes/).waitFor();
        assert.equal(await begin.isDisabled(), true);
        await notes.fill('Later edit');
        held.resolve();
      }
      await status.getByText(/Saved 1 answer/).waitFor();
      await page.clock.fastForward(300001);
      assert.match(await status.textContent(), /^Saved 1 answer/);
      assert.equal(await notes.inputValue(), scenario === 'lost' ? '' : 'Later edit');
      assert.equal(await begin.isEnabled(), true);
      assert.equal(requests.filter(path => path === '').length, 1);
      assert.equal(requests.filter(path => path === '/check').length, scenario === 'late-save' ? 0 : 1);
      assert.equal(s.get('SELECT count(*) n FROM fixture_proofs').n, 1);
      return;
    }
    await notes.fill('draft\u200dhidden');
    await begin.click();
    await status.getByText(/Edit your notes for H1/).waitFor();
    await notes.fill('token: hidden\u200d');
    await begin.click();
    await status.getByText(/withheld text/).waitFor();
    assert.doesNotMatch(await status.textContent(), /hidden|H1|token/);
    await notes.fill('Correction');
    await begin.click();
    await save.waitFor();
    s.run('UPDATE questions SET recommendation=?', 'hidden\r\ntext');
    await save.click();
    await status.getByText(/ask the question again/).waitFor();
    assert.doesNotMatch(await status.textContent(), /hidden/);
    s.run('UPDATE questions SET recommendation=NULL');
    await begin.click();
    await save.waitFor();
    s.run('UPDATE questions SET recommendation=?', 'Different');
    await save.click();
    await status.getByText(/Question changed/).waitFor();
    s.run('UPDATE questions SET recommendation=NULL');
    for (let i = 1; i < 64; i++) assert.equal(post('/begin', { inputs: items }).state, 'review');
    await begin.click();
    await status.getByText(/Too many pending reviews/).waitFor();
    db.clock.now += 300000;
    await page.clock.fastForward(300000);
    await begin.click();
    await save.click();
    await check.click();
    await status.getByText(/Check again before retrying/).waitFor();
    await check.click();
    await page.waitForFunction(() => !document.querySelector('section button').disabled);
    await page.clock.fastForward(300001);
    await status.getByText(/Check the question list/).waitFor();
    assert.match(await status.textContent(), /Copy any notes.*reload/);
    assert.doesNotMatch(await status.textContent(), /failed|nothing saved|retry/i);
    assert.equal(await check.count(), 0);
    assert.equal(await begin.isDisabled(), true);
    assert.equal(await notes.inputValue(), 'Correction');
    assert.equal(requests.filter(path => path === '').length, 3);
    assert.equal(requests.filter(path => path === '/check').length, 2);
    assert.equal(s.get('SELECT count(*) n FROM fixture_proofs').n, 1);
  } finally {
    cleanup?.();
    await page.close();
  }
}
