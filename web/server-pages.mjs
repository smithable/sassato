// The pages that only the server has (src/server.ts): signing in, answering, writing and who may connect.
import { escape } from "./markdown.mjs";
import { layout, questionsPage } from "./render.mjs";

const extra = `<style>
form.write{display:grid;gap:.7rem;margin-top:1rem;max-width:46rem}form.write label{display:grid;gap:.25rem}
form.write .row{display:flex;gap:.5rem;align-items:baseline}form.write :is(textarea,input:not([type=radio],[type=checkbox]),select){width:100%;font:inherit;padding:.5rem;border:1px solid var(--line);border-radius:.4rem;background:var(--paper);color:var(--text)}
button{font:inherit;font-weight:650;padding:.55rem 1rem;border:0;border-radius:.45rem;background:#146653;color:#fff;cursor:pointer;justify-self:start}button:disabled{opacity:.55;cursor:default}
button.plain{background:none;color:inherit;border:1px solid currentColor;padding:.3rem .7rem}[role=status]{min-height:1.5rem;overflow-wrap:anywhere}
pre.secret{white-space:pre-wrap;overflow-wrap:anywhere;padding:.8rem;border:1px solid var(--line);border-radius:.4rem;background:var(--paper)}section{margin-top:2rem}[hidden]{display:none!important}form.write .fields{display:grid;gap:.7rem}
.review{display:grid;gap:.7rem;margin:0}.review p{margin:0}.review article{padding:1rem;border:1px solid var(--line);border-radius:.4rem;background:var(--paper)}.review [data-field],.review li{white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:.6rem}.review [data-field=answer]{border-left:.3rem solid #146653;padding-left:.6rem}
header nav{flex-wrap:wrap}
</style>`;
const script = '<script type="module" src="/app.js"></script>';
const status = '<p role="status" aria-live="polite"></p>';

/** How a signed-in person answers what the first page shows. */
export const answerLine = "You answer under Questions, with your passkey.";

/** For people who are not signed in: no links to pages they cannot open. */
function outside(heading, content) {
  return layout("", heading, content).replace(/<header>[\s\S]*?<\/header>/, "<header><nav><strong>Sassato</strong></nav></header>").replace("</head>", `${extra}${script}</head>`);
}
export const login = () => outside("Sign in", `<p class="lead">Use the passkey you registered for this server.</p><button id="login">Sign in with a passkey</button>${status}`);
export const enrol = () => outside("Register a passkey", `<p class="lead">This link works once. Your device will ask for your PIN, fingerprint or face.</p>
<form class="write" id="enrol"><label>Name of this device (optional)<input name="label" maxlength="100" placeholder="Work laptop"></label><button>Register a passkey</button>${status}</form>`);

/** Adds what only a signed-in person sees to a page of the local web view. */
export function signedIn(page, human) {
  return page.replace("</nav></header>", `<a href="/questions">Questions</a><a href="/machines">Machines</a><a href="/write">Write</a><a href="/access">Access</a><button class="plain" id="logout">Sign out ${escape(human)}</button></nav></header>`)
    .replace("</head>", `${extra}${script}</head>`);
}

const form = (type, content, button) => `<form class="write" data-action="${type}">${content}<button>${button}</button>${status}</form>`;
const input = (label, name, more = "") => `<label>${label}<input name="${name}" ${more}></label>`;
const roleList = (roles) => `<datalist id="roles">${roles.map((role) => `<option value="${escape(role)}">`).join("")}</datalist>`;

function answerForm(item) {
  if (item.withheld) return '<p class="subtle">Answer this one in a terminal on the server.</p>';
  const command = item.command ? `<p><strong>The command it asks about:</strong></p><pre class="secret">${escape(item.command)}</pre>` : "";
  const choices = item.options.map((option, index) => `<label class="row"><input type="radio" name="choice" value="${index + 1}">${index + 1}. ${escape(option)}</label>`).join("");
  // The answer names the words it was given to (shown), so other words are refused. A reload must not put old choices beside a new question.
  return `<p class="caption subtle">Asked by ${escape(item.asked_by)}</p>${command}<form class="write" data-action="answer" autocomplete="off"><div class="fields"><input type="hidden" name="question" value="${escape(item.id)}"><input type="hidden" name="shown" value="${escape(item.shown)}">${choices ? `<fieldset><legend>Your choice</legend>${choices}</fieldset>` : ""}
<label>${choices ? "Notes (optional)" : "Your answer"}<textarea name="notes" rows="2"></textarea></label>${item.rule ? `<p class="caption">This decides a rule proposal: either answer closes ${escape(item.task_id)}.</p>` : '<label class="row"><input type="checkbox" name="close">Also close the task</label>'}<button>Review my answer</button></div>${status}</form>`;
}
export const questions = (items) => questionsPage({ at: Date.now(), value: items }, { form: answerForm, lead: "You read each answer once more before your passkey signs it, so agents can see it came from you." });

export const write = (roles) => layout("/write", "Write", `${roleList(roles)}
<section><h2>Message to agents</h2>${form("message", `${input("To (roles separated by commas, or all)", "to", 'list="roles" required')}<label>Message<textarea name="body" rows="4" required></textarea></label><label class="row"><input type="checkbox" name="urgent">Urgent: wake them now</label>`, "Send with my passkey")}</section>
<section><h2>New task</h2>${form("task", `${input("Title", "title", "required")}<label>Description<textarea name="body" rows="4"></textarea></label>${input("For (optional)", "for", 'list="roles"')}`, "Add with my passkey")}</section>`);

const day = (value) => value ? escape(value.slice(0, 16).replace("T", " ")) : "—";
const table = (heads, rows) => rows.length ? `<div class="table"><table><thead><tr>${heads.map((head) => `<th scope="col">${head}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : '<p class="subtle">None yet.</p>';
const revoke = (type, field, row) => row.revoked_at ? `revoked ${day(row.revoked_at)}` : form(type, `<input type="hidden" name="${field}" value="${row.id}">`, "Revoke");

const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const stopOf = ({ stop }) => !stop ? "" : stop.acknowledged_at ? `Stopped and saved (${escape(stop.id)})` : `Asked to stop (${escape(stop.id)}), not confirmed yet`;
const ago = (value) => { const minutes = value ? Math.round((Date.now() - Date.parse(value)) / 60_000) : undefined; return minutes === undefined ? "never" : minutes < 2 ? "just now" : minutes < 120 ? `${minutes} minutes ago` : minutes < 2880 ? `${Math.round(minutes / 60)} hours ago` : `on ${day(value)}`; };

function machine(item) {
  const rows = item.roles.map((role) => [escape(role.role), role.waits ? "waiting for work" : role.running ? "running a command" : role.seen_at ? `last seen ${ago(role.seen_at)}` : "not seen yet", role.tasks.map((task) => `${escape(task.id)} ${escape(task.title)}`).join("<br>") || "—", stopOf(role) || "—"]);
  const reach = item.connected ? "" : " It is not connected now: a stop reaches it when it is back.";
  return `<article><h2>${escape(item.name)}</h2><p>${item.stopped_at ? `<strong>Stopped</strong> by ${escape(item.stopped_by)} ${ago(item.stopped_at)}.` : item.connected ? "Connected." : item.seen_at ? `Not connected; last seen ${ago(item.seen_at)}.` : "Not connected yet."} ${item.offline_hours ? item.copied_at ? `Its own copy is from ${ago(item.copied_at)}.` : "It has no copy of its own yet." : "It keeps no copy."}</p>
${table(["Role", "Now", "Working on", "Stop"], rows)}
${item.stopped_at ? form("machine-resume", hidden("machine", item.name), `Let ${escape(item.name)} work again`) : form("machine-stop", hidden("machine", item.name), `Stop ${escape(item.name)}`)}
<p class="caption subtle">${item.stopped_at ? reach : `Its agents finish safely, save where they are and wait.${reach}`}</p>
${form("machine-offline", `${hidden("machine", item.name)}${input("Hours it may work without the server (0: not at all, and no copy)", "hours", `type="number" min="0" max="144" required value="${item.offline_hours}"`)}`, "Save")}</article>`;
}
export const machines = (items) => layout("/machines", "Machines", items.length ? items.map(machine).join("") : '<p class="lead">No machine yet. Make an API key under <a href="/access">Access</a> and name the machine it is for.</p>');

export const access = ({ human, server, workspace, keys, passkeys, roles, snapshot }) => layout("/access", "Access", `${roleList(roles)}
<p class="lead subtle">Times are UTC. ${!snapshot.on ? "<strong>Automatic backup is off.</strong>" : snapshot.error ? `<strong>The last backup failed:</strong> ${escape(snapshot.error)}` : `Backed up every ${snapshot.minutes} minutes when something changed; last checked ${day(snapshot.at)}.`}${snapshot.offsite_error ? ` <strong>The copy to S3 failed:</strong> ${escape(snapshot.offsite_error)}` : snapshot.offsite_at ? ` In S3 since ${day(snapshot.offsite_at)}.` : ""}${snapshot.check_error ? ` <strong>The last backup could not be restored:</strong> ${escape(snapshot.check_error)}` : snapshot.check_at ? ` Restored as a test ${day(snapshot.check_at)}.` : ""}</p>
<section data-server="${escape(server)}" data-workspace="${escape(workspace)}"><h2>API keys for agents</h2>${table(["Key", "Role", "Machine", "Made", "Expires", "Last used", ""], keys.map((key) => [key.id, escape(key.role), escape(key.machine), `${day(key.created_at)} by ${escape(key.created_by)}`, day(key.expires_at), day(key.last_used_at), revoke("key-revoke", "key", key)]))}
${form("key-add", `${input("Role", "role", 'list="roles" required')}${input("Machine", "machine", 'required pattern="[a-z][a-z0-9_-]*" title="Lowercase letters, digits, - and _" placeholder="laptop"')}${input("Expires after days (optional)", "days", 'type="number" min="1" max="3650"')}`, "Make a key")}</section>
<section><h2>Passkeys of ${escape(human)}</h2>${table(["Passkey", "Device", "Kind", "Registered", "Last used", ""], passkeys.map((key) => [key.id, escape(key.label ?? ""), key.synced ? "synced between devices" : "this device only", day(key.created_at), day(key.last_used_at), revoke("passkey-revoke", "passkey", key)]))}
${form("passkey-invite", "", "Make a link to add a passkey")}</section>`);
