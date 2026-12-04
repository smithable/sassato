import fs from 'node:fs';
function rep(f, a, b) {
  const s = fs.readFileSync(f, 'utf8');
  if (s.split(a).length !== 2) throw new Error(`anchor in ${f}: ${a.slice(0, 70)}`);
  fs.writeFileSync(f, s.split(a).join(b));
}
const svc = 'src/supervisor-service.ts', test = 'test/supervisor-service.test.mjs';
// (2) a session answers a ping only between turns: overdue is the nudge time after the request, not the ping's own 2 minutes
rep(svc, "(Date.parse(pinged.acknowledged_at) <= Date.parse(pinged.deadline) ? 'acknowledged' : 'late') : now > Date.parse(pinged.deadline) ? 'overdue' : 'pending'",
  "(Date.parse(pinged.acknowledged_at) <= Date.parse(pinged.requested_at) + pace ? 'acknowledged' : 'late') : now > Date.parse(pinged.requested_at) + pace ? 'overdue' : 'pending'");
// (3) the log says an action happened only after the transaction committed
rep(svc, "      s.tx(() => {\n        if (activeStop(s, [role, actor])) { io.log({ event: 'stand-down', role, reason: 'a STOP is active for the role or the supervisor' }); return; }",
  "      const lines: Row[] = [];\n      s.tx(() => {\n        lines.length = 0;\n        if (activeStop(s, [role, actor])) { lines.push({ event: 'stand-down', role, reason: 'a STOP is active for the role or the supervisor' }); return; }");
rep(svc, "if (activeStop(s, [role, actor])) { io.log({ event: 'stand-down', role, act, reason: 'a STOP arrived before the action' }); break; } else io.log({ event: 'action', role, act, outcome: perform(s, now, role, act, look, decision) });\n      });",
  "if (activeStop(s, [role, actor])) { lines.push({ event: 'stand-down', role, act, reason: 'a STOP arrived before the action' }); break; } else lines.push({ event: 'action', role, act, outcome: perform(s, now, role, act, look, decision) });\n      });\n      for (const line of lines) io.log(line);");
rep(svc, "io.log({ event: 'stand-down', role, reason: 'unknown state: the round skipped this role', error:", "io.log({ event: 'stand-down', role, reason: 'unknown state or a rolled-back write: the round skipped this role, nothing it did stands', error:");
// tests: the unanswered case now takes the nudge time
rep(test, "mock.timers.tick(3 * 60_000);", "mock.timers.tick(3 * 60_000);\n  assert.equal(f.round(live)[0].decision.verdict, 'pending', 'a session answers only between turns: not overdue after the ping’s own 2 minutes');\n  mock.timers.tick(30 * 60_000);");
rep(test, "assert.equal(at(180_000).ping, 'overdue');", "assert.equal(at(180_000).ping, 'pending');\n  assert.equal(at(31 * 60_000).ping, 'overdue');");
rep(test, "test('a report about the first role in the chain goes to the next, never to itself'", "test('a report about the first role in the chain goes to the second when the reporter is in no chain'");
// unit file and docs: a role of its own
rep('deploy/sassato-supervisor.service', "--as hassist", "--as supervisor");
rep('deploy/sassato-supervisor.service', "# --as names the role the service writes as; its mail and reports come from that role, and its chain skips it.", "# --as names a role of its own, made by a human at install (not hassist or fable: a report skips its reporter, so the\n# service must not be a chain member, or a report about the first member would find nobody).");
rep('docs/commands.md', "observation only; unit file `deploy/sassato-supervisor.service`, installed by a human).", "observation only; unit file `deploy/sassato-supervisor.service`, installed by a human; it runs as a role of its own,\n`--as supervisor`, made by a human at install and in no chain, since a report skips its reporter).");
