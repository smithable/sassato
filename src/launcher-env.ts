/** The launcher's own environment for another role's provider: without the credentials and handles of a managed
 *  generation the launcher itself may be running as (worker token and generation, successor and attended launch
 *  tokens, Codex thread handles), and without what its own launch asked for (T4733). A role it starts gets its own from its own launch, never these (T2967 L2). */
const OWN = /^SASSATO_(WORKER|SUCCESSOR|ATTENDED|CODEX|ASKED)_/;
export function launcherEnvironment(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(from).filter(([name]) => !OWN.test(name)));
}
