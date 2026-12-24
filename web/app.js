// Passkeys and the forms that a passkey signs. The pages work without it, to read only.
const bytes = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (letter) => letter.charCodeAt(0));
const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function post(path, value) {
  const reply = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  const said = await reply.json().catch(() => ({}));
  if (!reply.ok) throw new Error(said.error ?? "The server did not answer as expected");
  return said;
}
const list = (keys) => keys?.map((key) => ({ ...key, id: bytes(key.id) }));
async function sign(publicKey) {
  const { rawId, response } = await navigator.credentials.get({ publicKey: { ...publicKey, challenge: bytes(publicKey.challenge), allowCredentials: list(publicKey.allowCredentials) } });
  return { credentialId: text(rawId), clientDataJSON: text(response.clientDataJSON), authenticatorData: text(response.authenticatorData), signature: text(response.signature) };
}

/** Runs a step with its button off, and says what went wrong beside it. */
async function during(button, status, step) {
  button.disabled = true;
  status.textContent = "Waiting for your passkey…";
  try { await step(); }
  catch (error) { status.textContent = error.name === "NotAllowedError" ? "Cancelled, or the passkey did not answer in time." : error.name === "InvalidStateError" ? "This device already has a passkey here." : error.message; }
  finally { button.disabled = false; }
}

const login = document.querySelector("#login");
login?.addEventListener("click", () => during(login, document.querySelector("[role=status]"), async () => {
  const { publicKey } = await post("/login/begin", {});
  await post("/login/finish", { challenge: publicKey.challenge, assertion: await sign(publicKey) });
  location.assign("/");
}));

const enrol = document.querySelector("#enrol");
enrol?.addEventListener("submit", (event) => {
  event.preventDefault();
  during(enrol.querySelector("button"), enrol.querySelector("[role=status]"), async () => {
    const code = location.hash.slice(1), { publicKey } = await post("/enrol/begin", { code });
    const made = await navigator.credentials.create({ publicKey: { ...publicKey, challenge: bytes(publicKey.challenge),
      user: { ...publicKey.user, id: bytes(publicKey.user.id) }, excludeCredentials: list(publicKey.excludeCredentials) } });
    await post("/enrol/finish", { code, challenge: publicKey.challenge, label: enrol.elements.label.value.trim(), registration: {
      credentialId: text(made.rawId), clientDataJSON: text(made.response.clientDataJSON), authenticatorData: text(made.response.getAuthenticatorData()) } });
    location.assign("/login");
  });
});

document.querySelector("#logout")?.addEventListener("click", async () => { await post("/logout", {}).catch(() => {}); location.assign("/login"); });

function actionOf(form) {
  const action = { type: form.dataset.action };
  for (const field of form.elements) {
    if (!field.name || field.type === "radio" && !field.checked) continue;
    if (field.type === "checkbox") { if (field.checked) action[field.name] = true; continue; }
    const value = field.value.trim();
    if (value) action[field.name] = field.type === "radio" || field.type === "number" ? Number(value) : value;
  }
  return action;
}
function show(status, heading, content) {
  const secret = document.createElement("pre");
  secret.className = "secret";
  secret.textContent = content;
  status.replaceChildren(heading, secret);
}
for (const form of document.querySelectorAll("form[data-action]")) form.addEventListener("submit", (event) => {
  event.preventDefault();
  const status = form.querySelector("[role=status]");
  during(form.querySelector("button"), status, async () => {
    const action = actionOf(form), { publicKey } = await post("/write/begin", { action });
    const done = await post("/write/finish", { challenge: publicKey.challenge, assertion: await sign(publicKey) });
    if (done.secret) {
      const { server, workspace } = form.closest("section").dataset;
      form.reset();
      return show(status, `${done.id} is shown only now. Save the key in a file only the agent can read (chmod 600), then set:`,
        `${done.secret}\n\nSASSATO_SERVER=${server}\nSASSATO_WORKSPACE=${workspace}\nSASSATO_ROLE=${done.role}\nSASSATO_API_KEY_FILE=/path/to/the/key`);
    }
    if (done.link) return show(status, "Open this link on the other device within 10 minutes. It works once:", done.link);
    if (action.type === "message" || action.type === "task") { form.reset(); status.textContent = `Done: ${done.id}`; return; }
    location.reload();
  });
});
