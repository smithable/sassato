// Passkeys and the forms that a passkey signs. The pages work without it, to read only.
import { element, reviewCard } from "./review-card.mjs";

const bytes = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (letter) => letter.charCodeAt(0));
const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

async function post(path, value, signal) {
  const reply = await fetch(path, { method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  const said = await reply.json().catch(() => undefined), read = said !== null && typeof said === "object";
  // `replied` tells a server that answered from one that never heard. A reply that cannot be read says nothing, a 200 too.
  if (!reply.ok || !read) throw Object.assign(new Error(read && said.error || "The server did not answer as expected"), { code: read ? said.code : undefined, replied: true });
  return said;
}
const list = (keys) => keys?.map((key) => ({ ...key, id: bytes(key.id) }));
async function sign(publicKey) {
  const { rawId, response } = await navigator.credentials.get({ publicKey: { ...publicKey, challenge: bytes(publicKey.challenge), allowCredentials: list(publicKey.allowCredentials) } });
  return { credentialId: text(rawId), clientDataJSON: text(response.clientDataJSON), authenticatorData: text(response.authenticatorData), signature: text(response.signature) };
}

const wrong = (error) => error.name === "NotAllowedError" ? "Cancelled, or the passkey did not answer in time." : error.name === "InvalidStateError" ? "This device already has a passkey here." : error.message;
/** Runs a step with its button off, and says what went wrong beside it. */
async function during(button, status, step) {
  button.disabled = true;
  status.textContent = "Waiting for your passkey…";
  try { await step(); }
  catch (error) { status.textContent = wrong(error); }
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
for (const form of document.querySelectorAll("form[data-action]:not([data-action=answer])")) form.addEventListener("submit", (event) => {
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

/** What the passkey will sign, read from the very text whose hash it signs. */
async function signedText(publicKey, payload) {
  if (text(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload))) !== publicKey.challenge) throw new Error("The server asks for a signature on something else than it shows");
  const [, , workspace, human, , , action, decision] = JSON.parse(payload);
  return { workspace, human, card: { id: action.question, task: decision.task.slice(1), title: decision.title ?? "Not shown: it may hold a password or key", askedBy: decision.asked_by,
    question: decision.question, options: decision.options, recommendation: decision.recommendation, command: decision.command,
    choice: action.choice ?? null, answer: decision.answer, close: decision.closes, closesAlways: decision.closes && action.close !== true } };
}

/** How long a save may take before the page asks what became of it. */
const REPLY_MS = 20_000;

/** An answer: read it as it will be signed, then confirm. Other cards on the page keep what is filled in. */
function answering(form) {
  const fields = form.querySelector(".fields"), status = form.querySelector("[role=status]"), question = form.elements.question.value;
  status.tabIndex = -1;
  const say = (...parts) => { status.replaceChildren(...parts); status.focus(); };
  const button = (words, act, more = {}) => { const made = element("button", words, { type: "button", ...more }); made.addEventListener("click", act); return made; };
  /** Code 4 says that something is no longer as the page has it. */
  const refused = (error, words) => say(words, ...(error.code === 4 ? [" ", button("Load the questions again", () => location.reload(), { class: "plain" })] : []));

  function review(publicKey, { workspace, human, card }) {
    const { challenge } = publicKey, settle = () => post("/write/settle", { question, challenge }, AbortSignal.timeout(REPLY_MS));
    const confirm = button("Answer with my passkey", save), leave = button("Go back and change it", async () => {
      confirm.disabled = leave.disabled = true;
      // Nothing was signed yet, so nothing can be saved, also when the server does not hear of this.
      await settle().catch(() => undefined);
      back({}, "Nothing was saved. What you filled in is still here.");
    }, { class: "plain" });
    const heading = element("h2", "Read your answer once more", { tabindex: -1 }), buttons = element("div", null, { class: "row" });
    const section = element("section", null, { class: "review", "aria-label": `Your answer to ${question}` });
    buttons.append(confirm, leave);
    section.append(heading, element("p", `Your passkey signs exactly this, as ${human} in ${workspace}. Confirm within 5 minutes.${card.command === null ? "" : " Answering does not run the command."}`), reviewCard(card), buttons);
    fields.hidden = true;
    form.insertBefore(section, status);
    heading.focus();

    function back(error, words) { section.remove(); fields.hidden = false; refused(error, words); }
    function saved() { form.replaceChildren(status); say(`Your answer to ${question} is saved and signed. `, element("a", "Show what still waits for you", { href: "/questions" })); }
    async function save() {
      confirm.disabled = leave.disabled = true;
      status.textContent = "Waiting for your passkey…";
      let assertion;
      try { assertion = await sign(publicKey); }
      catch (error) { confirm.disabled = leave.disabled = false; return say(`${wrong(error)} Nothing was saved.`); }
      status.textContent = "Saving…";
      try {
        const done = await post("/write/finish", { challenge, assertion }, AbortSignal.timeout(REPLY_MS));
        if (done.id !== question || !/^E\d+$/.test(done.proof)) throw Object.assign(new Error("The server did not answer as expected"), { replied: true });
      } catch (error) { return find(error); }
      saved();
    }
    /** After a save that did not say it worked: never send it again, but ask what became of it. That also ends it. */
    async function find(error) {
      status.textContent = "Checking whether your answer was saved…";
      try {
        const known = (await settle()).saved;
        if (known === true) return saved();
        // Only a plain no is a no.
        if (known !== false) throw new Error("The server did not answer as expected");
        back(error, `${error.replied ? error.message : "Your answer did not reach the server"}. Nothing was saved. What you filled in is still here.`);
      } catch (still) {
        buttons.replaceChildren(button("Check whether it was saved", () => find(error)));
        say(`It is not certain whether your answer was saved (${still.message}). Check before you answer again. If you were signed out, sign in and open Questions: an answer that was saved no longer waits there.`);
      }
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const start = fields.querySelector("button");
    if (fields.hidden || start.disabled) return;
    start.disabled = true;
    status.textContent = "";
    try {
      const { publicKey, payload } = await post("/write/begin", { action: actionOf(form) });
      review(publicKey, await signedText(publicKey, payload));
    } catch (error) { refused(error, `${error.message}. Nothing was saved.`); } finally { start.disabled = false; }
  });
}
for (const form of document.querySelectorAll("form[data-action=answer]")) answering(form);
