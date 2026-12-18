// Unmounted components. Only the offline harness supplies the synthetic transaction.
function element(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function field(parent, label, name, value) {
  if (value == null) return;
  parent.append(element('strong', label), element('div', value, { 'data-field': name }));
}

// Consent is available only when the reviewed snapshot explicitly permits it.
function restriction(row) {
  if (row.commandStatus === 'completed') return 'Already run. A correction cannot repeat or undo it.';
  if (row.commandStatus === 'unknown') return 'Outcome unknown. This command may have run and cannot be approved again.';
  if (row.commandStatus !== 'available') return 'Command not supported for approval here.';
  return null;
}

export function reviewCard(row, index) {
  const card = element('article', null, { 'data-id': row.id });
  card.append(element('h3', (index + 1) + '. ' + row.id + ' · T' + row.task));
  field(card, 'Task', 'title', row.title);
  field(card, 'Question', 'question', row.question);
  const options = element('ol');
  for (const option of row.options) options.append(element('li', option));
  if (row.options.length) card.append(options);
  field(card, 'Recommendation', 'recommendation', row.recommendation);
  field(card, 'Previous answer', 'prior', row.prior);
  field(card, 'Selection', 'selection', row.choice === null ? 'Notes only' : 'Option ' + row.choice);
  field(card, 'Exact answer', 'answer', row.answer);
  field(card, 'Command', 'command', row.command);
  if (row.command) field(card, 'Decision', 'consent', restriction(row) ??
    (row.commandTick ? 'Approval ticked' : 'No approval'));
  return card;
}

function draftCard(row) {
  const card = element('fieldset', null, { 'data-id': row.id });
  if (row.withheld) {
    card.append(element('legend', row.id), element('p', 'Question withheld'));
    return { card, read: () => null };
  }
  card.append(element('legend', row.id + ' · ' + row.title), element('p', row.question));
  field(card, 'Recommendation', 'recommendation', row.recommendation);
  const history = element('div');
  field(history, 'Previous answer', 'prior', row.prior);
  card.append(history);
  function control(label, input) {
    const wrap = element('label');
    wrap.append(input, document.createTextNode(label));
    card.append(wrap);
    return input;
  }
  const choices = row.options.map((option, i) => control(option,
    element('input', null, { type: 'radio', name: row.id, value: i + 1 })));
  const notes = element('textarea', null, { 'aria-label': 'Notes for ' + row.id });
  const tick = element('input', null, { type: 'checkbox', 'aria-label': 'Also approve running this for ' + row.id });
  const include = element('input', null, { type: 'checkbox', class: 'include' });
  function resetTick() {
    tick.checked = false;
    tick.disabled = !row.command || !!restriction(row) || !choices.some(radio => radio.checked);
  }
  resetTick();
  for (const radio of choices) radio.onchange = resetTick;
  if (choices.length) {
    const clear = element('button', 'Clear choice', { type: 'button' });
    clear.onclick = () => {
      for (const radio of choices) radio.checked = false;
      resetTick();
      notes.focus();
    };
    card.append(clear);
  }
  card.append(element('label', 'Notes for ' + row.id, { for: 'note-' + row.id }), notes);
  notes.id = 'note-' + row.id;
  field(card, 'Exact command', 'command', row.command);
  if (row.command && restriction(row)) card.append(element('p', restriction(row), { 'data-field': 'consent' }));
  else if (row.command) {
    const command = card.querySelector('[data-field=command]');
    command.id = 'command-' + row.id;
    tick.setAttribute('aria-describedby', command.id);
    control('Also approve running this', tick);
  }
  control('Include ' + row.id + ' in this Save', include);
  include.onchange = () => { if (!include.checked) resetTick(); };
  function read() {
    if (!include.checked) return null;
    const radio = choices.find(item => item.checked);
    return { question: row.id, choice: radio ? Number(radio.value) : undefined,
      notes: notes.value, commandTick: !tick.disabled && tick.checked };
  }
  function committed(saved) {
    history.replaceChildren();
    field(history, 'Previous answer', 'prior', saved.answer);
    row.prior = saved.answer;
    const current = read();
    if (!current || (current.choice ?? null) !== saved.choice || current.notes !== saved.notes ||
        current.commandTick !== saved.commandTick) return;
    include.checked = false;
    notes.value = '';
    for (const radio of choices) radio.checked = false;
    resetTick();
  }
  return { card, read, notes, committed, resetTick, row };
}

// Reject edits made against an older question, even when the selected index still exists.
function matches(draft, frozen) {
  return ['id', 'title', 'task', 'question', 'recommendation', 'prior', 'command', 'commandStatus']
    .every(key => draft[key] === frozen[key]) &&
    draft.options.length === frozen.options.length && draft.options.every((s, i) => s === frozen.options[i]);
}

export function mountQuestions(root, rows, transaction) {
  const status = element('p', '', { role: 'status', tabindex: -1, 'aria-live': 'polite' });
  const review = element('section', null, { 'aria-label': 'Frozen review' });
  const drafts = structuredClone(rows).map(draftCard);
  const begin = element('button', 'Review selected answers');
  const summary = element('h2', 'Drafts');
  root.replaceChildren(element('h1', 'Questions'), status, review, summary, ...drafts.map(d => d.card), begin);
  function announce(text) {
    status.textContent = text;
    status.focus();
  }
  function finish(text) {
    review.replaceChildren();
    begin.disabled = false;
    announce(text);
  }
  begin.onclick = async () => {
    const selected = drafts.filter(d => d.read());
    if (!selected.length) return announce('Include at least one answer.');
    const inputs = selected.map(d => d.read());
    const empty = inputs.findIndex(i => !i.choice && !i.notes.trim());
    if (empty >= 0) {
      announce('Choose an option or write a note for ' + inputs[empty].question + '.');
      selected[empty].notes.focus();
      return;
    }
    function refusalReason(result) {
      if (result?.state === 'refused') {
        switch (result.reason) {
          case 'withheld': return 'Review contains withheld text.';
          case 'changed': return 'Question changed. Refresh before choosing again.';
          case 'pending-limit': return 'Too many pending reviews. Wait for older reviews to expire.';
          case 'invisible': break;
          default: return;
        }
      }
      const id = result?.invisibleQuestion;
      if (typeof id !== 'string' || !/^H[1-9][0-9]*$/.test(id) || !inputs.some(i => i.question === id)) return;
      if (typeof result.fixed !== 'boolean') return;
      const examples = 'Check for invisible or control characters, including Windows carriage returns, soft hyphens and joiners in emoji.';
      return result.fixed
        ? id + ' contains text you cannot edit here. Ask the sender to correct it and ask the question again. ' + examples
        : 'Edit your notes for ' + id + ' before reviewing again. ' + examples;
    }
    begin.disabled = true;
    let attempt;
    try {
      attempt = await transaction.begin(inputs);
    } catch {
      return finish('Review unavailable. Check your drafts and refresh changed questions. Nothing saved.');
    }
    const reason = refusalReason(attempt);
    if (reason) return finish(reason + ' Nothing saved. Drafts kept.');
    const { display, handle: challenge, scope, expires } = attempt ?? {};
    const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
    if (!opaque(challenge) || !opaque(scope) || !Array.isArray(display) || !Number.isFinite(expires)) {
      return finish('Review unavailable. Nothing saved. Drafts kept.');
    }
    if (display.length !== selected.length || !display.every((q, i) => matches(selected[i].row, q))) {
      return finish('Question changed. Refresh before choosing again. Nothing saved.');
    }
    const heading = element('h2', display.length === 1 ? 'Review 1 answer' : 'Review ' + display.length + ' answers', { tabindex: -1 });
    const save = element('button', 'Save with one simulated verification');
    const back = element('button', 'Back to drafts');
    back.onclick = () => finish('Review discarded. Drafts kept.');
    const expiry = new Date(expires);
    const deadline = element('p', 'Review expires at ');
    deadline.append(element('time', expiry.toLocaleString(), { datetime: expiry.toISOString() }));
    review.replaceChildren(heading, element('p', 'Only these answers will be saved together. Later edits stay in Drafts.'),
      deadline, ...display.map(reviewCard), save, back);
    status.textContent = '';
    heading.focus();
    let pending = false, stopped = false, settled = false, timer, checkUntil;
    function matchesReply(reply, state) {
      return reply?.scope === scope && reply.state === state &&
        Object.keys(reply).length === 2;
    }
    function stopChecking() {
      if (stopped || settled) return;
      stopped = true;
      clearTimeout(timer);
      selected.forEach(draft => draft.resetTick());
      review.replaceChildren();
      // Keep submission disabled. A client deadline says nothing about commit.
      announce('Save outcome unknown. Check the question list to see whether your answers were recorded. Drafts kept. Copy any notes you need before reloading the page.');
    }
    save.onclick = async () => {
      if (pending) return;
      pending = true;
      save.disabled = back.disabled = true;
      const now = Date.now();
      checkUntil = Math.min(now + 300000, expires);
      timer = setTimeout(stopChecking, Math.max(0, checkUntil - now));
      let result;
      try {
        result = await transaction.save(challenge, inputs);
      } catch {
        // A missing response is not a refusal. Never resubmit an uncertain Save.
        result = 'unknown';
      }
      if (matchesReply(result, 'committed')) return complete();
      if (settled || stopped) return;
      if (result?.scope === scope && result.state === 'refused') {
        return recover(refusalReason(result) ?? 'Save refused or expired.');
      }
      if (Date.now() >= checkUntil) return stopChecking();
      save.textContent = 'Check saved answers';
      save.disabled = false;
      save.onclick = async () => {
        if (stopped || settled || save.disabled) return;
        if (Date.now() >= checkUntil) return stopChecking();
        save.disabled = true;
        let receipt;
        try {
          receipt = await transaction.check(challenge);
        } catch { /* An unreachable store cannot rule out a commit. */ }
        if (matchesReply(receipt, 'committed')) return complete();
        if (settled || stopped) return;
        // Only a scoped Check of a server-closed attempt can rule out a commit.
        if (matchesReply(receipt, 'uncommitted')) return recover('Review expired.');
        if (Date.now() >= checkUntil) return stopChecking();
        save.disabled = false;
        announce('Outcome unknown. Check again before retrying.');
      };
      announce('Outcome unknown. Check saved answers. No retry sent.');
    };
    function recover(reason) {
      settled = true;
      clearTimeout(timer);
      selected.forEach(draft => draft.resetTick());
      finish(reason + ' Nothing saved. Drafts kept. Review command approvals again.');
    }
    function complete() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      selected.forEach((draft, i) => draft.committed(display[i]));
      finish('Saved ' + display.length + (display.length === 1 ? ' answer.' : ' answers.') + ' Other drafts kept.');
    }
  };
}
