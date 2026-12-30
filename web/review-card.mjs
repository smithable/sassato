// What a person reads before confirming an answer: the server's web app (app.js) and the offline batch review
// (question-review.mjs) show the same card. Text is set as text, never as markup.
export function element(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

export function field(parent, label, name, value) {
  if (value == null) return;
  parent.append(element('strong', label), element('div', value, { 'data-field': name }));
}

// Consent is available only when the reviewed snapshot explicitly permits it.
export function restriction(row) {
  if (row.commandStatus === 'completed') return 'Already run. A correction cannot repeat or undo it.';
  if (row.commandStatus === 'unknown') return 'Outcome unknown. This command may have run and cannot be approved again.';
  if (row.commandStatus !== 'available') return 'Command not supported for approval here.';
  return null;
}

export function reviewCard(row, index) {
  const card = element('article', null, { 'data-id': row.id });
  card.append(element('h3', (index === undefined ? '' : (index + 1) + '. ') + row.id + ' · T' + row.task));
  field(card, 'Task', 'title', row.title);
  field(card, 'Asked by', 'asker', row.askedBy);
  field(card, 'Question', 'question', row.question);
  const options = element('ol');
  for (const option of row.options) options.append(element('li', option));
  if (row.options.length) card.append(options);
  field(card, 'Recommendation', 'recommendation', row.recommendation);
  field(card, 'Previous answer', 'prior', row.prior);
  field(card, 'Selection', 'selection', row.choice === null ? 'Notes only' : 'Option ' + row.choice);
  field(card, 'Exact answer', 'answer', row.answer);
  field(card, 'Command', 'command', row.command);
  if (row.command && row.commandStatus !== undefined) field(card, 'Decision', 'consent', restriction(row) ??
    (row.commandTick ? 'Approval ticked' : 'No approval'));
  if (row.close !== undefined) field(card, 'The task afterwards', 'close', 'T' + row.task + (row.closesAlways ? ' is closed, as always when a rule proposal is answered' : row.close ? ' is closed' : ' stays open'));
  return card;
}
