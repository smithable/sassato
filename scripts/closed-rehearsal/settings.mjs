// The settings a closed copy may know, each with its shape. Whatever is not here stops the run until it has been read and
// added: a new name, a new field deep inside, or a value that is no role, model, number or switch.
import { execFileSync } from 'node:child_process';

const stop = (message) => { throw new Error(message); };
const NAME = /^[a-z][a-z0-9-]{0,31}$/, MODEL = /^(?:(?:claude|gpt|gemini)-[a-z0-9.-]{1,32}|opus|sonnet|haiku|fable)$/;
const is = (what, holds) => (value, at) => { if (!holds(value)) stop(`${at} is not ${what}, and no setting a copy may know`); };
const text = (what, pattern) => is(what, (value) => typeof value === 'string' && pattern.test(value)), one = (...values) => is(`one of ${values.join(', ')}`, (value) => values.includes(value));
const maybe = (shape) => (value, at) => { if (value !== null && value !== undefined) shape(value, at); };
const list = (shape) => (value, at) => { is('a list', Array.isArray)(value, at); value.forEach((each) => shape(each, at)); };
const plain = is('a set of fields', (value) => value !== null && typeof value === 'object' && !Array.isArray(value));
const map = (key, shape) => (value, at) => { plain(value, at); for (const [name, each] of Object.entries(value)) { key(name, at); shape(each, at); } };
const fields = (shapes) => (value, at) => {
  plain(value, at); const more = Object.keys(value).filter((key) => !Object.hasOwn(shapes, key));
  if (more.length) stop(`not on the list of settings a copy may know: ${more.map((key) => `${at}.${key}`).join(', ')}`);
  for (const [key, shape] of Object.entries(shapes)) shape(value[key], `${at}.${key}`);
};
const number = is('a small number', (value) => Number.isInteger(value) && value >= 0 && value <= 100), model = text('a model', MODEL);
const words = maybe(list(text('a word or a short phrase', /^[a-z0-9](?:[a-z0-9 ._/-]{0,58}[a-z0-9])?$/i)));

/** Refuses settings that hold more than the list; every role that is named must be one of the workspace's. */
export function checkSettings(settings) {
  const names = settings?.config?.roles?.map?.((role) => role?.name) ?? [], role = is('a role of the workspace', (value) => names.includes(value)), roles = maybe(list(role));
  fields({
    workspace: text('a name', NAME), configurationFingerprint: text('a fingerprint', /^[0-9a-f]{64}$/), handover_askers: roles,
    policy: fields({ worker_roles: list(role), maximum_workers: number }),
    config: fields({
      default_human: role, orchestrator: maybe(role), human_relays: maybe(map(role, list(role))), advisor: maybe(map(role, model)), checks: maybe(one(true, false)), handover_lines: maybe(one(true, false)), levels_required: maybe(one(true, false)),
      category_levels: maybe(fields({ levels: map(text('a category', /^[a-z]{1,16}$/), text('a level', /^tier-[123]\/(?:medium|high|xhigh|max)$/)), except: list(role) })),
      category_signs: maybe(list(fields({ category: text('a category', /^[a-z]{1,16}$/), title: words, text: words }))),
      workers: maybe(list(fields({ model, advisor: maybe(model), number }))),
      ...Object.fromEntries(['open_work_roles', 'named_roles', 'placement_roles', 'placement_start_roles', 'supervised_roles', 'replace_roles', 'actuate_roles', 'real_roles',
        'finish_roles', 'restart_roles', 'end_silent_roles', 'guard_relays', 'said_relays', 'close_confirmers', 'workers_names', 'level_setters'].map((key) => [key, roles])),
      roles: list(fields({
        name: text('a name', NAME), kind: one('agent', 'human'), provider: maybe(one('claude', 'codex', 'gemini')), model: maybe(model), reasoning_effort: maybe(one('minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
        sandbox_mode: maybe(one('read-only', 'workspace-write', 'danger-full-access')), approval_policy: maybe(one('untrusted', 'on-failure', 'on-request', 'never')),
        permission_mode: maybe(one('default', 'plan', 'auto', 'acceptEdits', 'dontAsk', 'bypassPermissions', 'manual')), viewer: one(0, 1),
      })),
    }),
  })(settings, 'settings');
}
/** The workspace's settings by the installed program's own commands, which only read. */
export function readSettings(sassato = (...args) => JSON.parse(execFileSync('sassato', [...args, '--json'], { encoding: 'utf8', timeout: 60_000 }))) {
  const { worker_roles, maximum_workers } = sassato('supervise', 'policy'), { handover_askers = [] } = sassato('workspace', 'settings');
  const settings = { ...sassato('grant', 'install-config'), policy: { worker_roles, maximum_workers }, handover_askers };
  checkSettings(settings);
  return settings;
}
