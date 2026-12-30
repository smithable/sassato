// What a list of steps works with, inside the closed copy only. A step is a command of the candidate's own command line, as an
// agent (its session's mark in the environment) or as the human (a terminal of its own and no mark), as on the machine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { ENVIRONMENT } from './closed.mjs';

const quote = (arg) => `'${arg.replaceAll("'", "'\"'\"'")}'`, typed = (words) => ['script', ['-qec', words, '/dev/null']];
/** The options whose words stay in a record: each says that this is a rehearsal. */
const WORDS = ['--reason', '--note', '--body', '--text', '--context', '--evidence'];

/** Whatever was thrown, as text. */
export const words = (error) => { try { return String(error?.stack ?? error); } catch { return inspect(error); } };

export class Rehearsal {
  constructor(plan, report, keep) {
    this.report = report; this.keep = keep; this.dir = '/rehearsal'; this.db = '/rehearsal/rehearsal.db';
    this.settings = plan.settings; this.workspace = plan.settings.workspace; this.human = plan.settings.config.default_human;
    this.env = { ...ENVIRONMENT, SASSATO_DB: this.db, SASSATO_WORKSPACE: this.workspace };
  }
  #spawn([program, args], env, cwd = this.dir) {
    const done = spawnSync(program, args, { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return { exit: done.status, answer: (done.stdout + done.stderr).replaceAll('\r\n', '\n') };
  }
  /** Each thing done stands in the report as failed from before it begins, and is taken out only when it held: steps that catch a failure do not pass. */
  #holds(did, look) {
    const { failures } = this.report, begun = { did, why: 'it began and did not hold' }; failures.push(begun);
    try { const seen = look(); failures.splice(failures.indexOf(begun), 1); return seen; } catch (error) { begun.why = words(error).slice(0, 3000); throw error; } finally { this.keep(); }
  }
  #command(as, argv, { exit = 0, wants = [], cwd } = {}) {
    for (const [at, arg] of argv.entries()) if (WORDS.includes(arg)) assert.match(argv[at + 1] ?? '', /rehearsal/i, `${arg} must say that this is a rehearsal`);
    const command = ['sassato', ...argv, '--as', as], human = as === this.human;
    const done = this.#spawn(human ? typed(command.map(quote).join(' ')) : [command[0], command.slice(1)], human ? this.env : { ...this.env, SASSATO_ROLE: as }, cwd);
    this.report.steps.push({ as, command: command.join(' '), exit: done.exit, expected: exit, answer: done.answer.slice(0, 6000) });
    assert.equal(done.exit, exit, `${command.join(' ')}: ${done.answer.slice(0, 3000)}`);
    for (const want of wants) assert.match(done.answer, want, `${command.join(' ')}: its answer lacks ${want}`);
    return done.answer;
  }
  /** A command of an agent's session. */
  agent(role, argv, options) { return this.#holds('agent()', () => { assert.notEqual(role, this.human, 'agent() takes no human'); return this.#command(role, argv, options); }); }
  /** A command of the human, typed in a terminal of their own. */
  asHuman(argv, options) { return this.#holds('asHuman()', () => this.#command(this.human, argv, options)); }
  /** Something looked at between two commands: it throws or gives false when it does not hold, and is waited for by the steps, not here. */
  check(name, look) {
    return this.#holds('check()', () => {
      const seen = look();
      assert.ok(typeof seen?.then !== 'function', `"${name}" gave a promise: await it first, then check`); assert.notEqual(seen, false, `"${name}" does not hold`);
      this.report.steps.push({ check: String(name), seen: seen === undefined ? 'holds' : JSON.parse(JSON.stringify(seen) ?? '"holds"') }); return seen;
    });
  }
  /** What these steps leave out, for the reader. */
  uncovered(text) { this.report.uncovered.push(String(text)); this.keep(); }
  /** The stand-in `name` answers a call that `starts` so with `out`, `err` and `exit`. */
  answer(name, rules) { writeFileSync(`/rehearsal/answers/${name}.json`, JSON.stringify(rules)); }
  /** A module of the candidate's build. */
  module(name) { return import(`/rehearsal/candidate/dist/${name}.js`); }
  /** A worktree of one invented repository, as the workers' folders are. */
  folder(name) {
    return this.#holds('folder()', () => {
      const git = (...args) => { const done = this.#spawn(['git', ['-c', 'user.name=Rehearsal', '-c', 'user.email=rehearsal@example.test', ...args]], this.env); assert.equal(done.exit, 0, done.answer); };
      const base = '/rehearsal/repository', path = `/rehearsal/folders/${name}`;
      if (!this.based) { git('init', '-q', '-b', 'main', base); git('-C', base, 'commit', '-q', '--allow-empty', '-m', 'Rehearsal'); this.based = true; }
      git('-C', base, 'worktree', 'add', '-q', '--detach', path);
      return path;
    });
  }

  /** The workspace's settings on an empty database, with the fingerprint the live one has. `init` takes a part of them only, so they are written by the function it calls. */
  async setUp() {
    const { config, configurationFingerprint, handover_askers } = this.settings, viewers = config.roles.filter((role) => role.viewer).map((role) => role.name);
    const roles = config.roles.filter((role) => !role.viewer).map(({ viewer: _viewer, ...role }) => role);
    const { Store } = await this.module('storage'), { initWorkspace } = await this.module('admin'), s = new Store(this.db, this.human, { create: true });
    try { initWorkspace(s, this.workspace, { ...config, roles, stop_file: '/rehearsal/stop', handover_askers }); } finally { s.close(); }
    this.uncovered('the workspace\'s own setting up: its settings are written by the function init calls, not by the commands that made them');
    for (const name of viewers) this.asHuman(['role', 'set', name, '--viewer']);
    const copied = JSON.parse(this.agent(config.orchestrator, ['grant', 'install-config', '--json'])).configurationFingerprint;
    this.report.configurationFingerprint = copied;
    assert.equal(copied, configurationFingerprint, 'the copy does not have the workspace\'s own configuration');
  }
  /** The guard that keeps a session out of the human's role is whole here too: by its mark, by a parent's mark, by no terminal. */
  guarded() {
    const { config } = this.settings, relays = config.human_relays?.[this.human] ?? [], session = config.roles.find((role) => role.kind === 'agent' && !role.viewer && !relays.includes(role.name)).name;
    const command = ['sassato', 'workspace', 'set', '--speed', 'fast', '--as', this.human], line = command.map(quote).join(' '), marked = { ...this.env, SASSATO_ROLE: session };
    for (const [name, call, env, why] of [
      ['a session\'s mark, in a terminal', typed(line), marked, /This session is .* not a relay/s],
      ['the mark on a parent only', typed(`env -u SASSATO_ROLE ${line}; exit $?`), marked, /This session is .* not a relay/s],
      ['no mark and no terminal', [command[0], command.slice(1)], this.env, /comes from the human's own terminal/],
    ]) {
      const { exit, answer } = this.#spawn(call, env);
      assert.equal(exit, 4, `the guard did not refuse ${name}: ${answer}`); assert.match(answer, why);
      this.report.guard.push({ name, exit, answer: answer.slice(0, 500) });
    }
  }
}
