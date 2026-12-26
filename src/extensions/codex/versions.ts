// The Codex CLI versions a human has marked tested: a record only, since T1193.
import { check } from '../../errors.js';
import type { Command, Setting } from '../../extension.js';
import type { Store } from '../../storage.js';

const VERSION = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;
export const versions: Setting = {
  // The one version every build before T1098 pinned.
  initial: ['0.167.0'],
  read(value) {
    check(Array.isArray(value) && value.length >= 1 && value.length <= 16 && value.every((v) => typeof v === 'string' && VERSION.test(v)), 'codex_versions must list 1 to 16 exact versions such as 0.167.0');
    return [...new Set(value as string[])];
  },
};
const load = () => import('../../workspace-settings.js');
const accepted = (settings: object) => (settings as { codex_versions: string[] }).codex_versions;
/** The change is a settings-updated event like any other, so the history shows who accepted what and when. */
export async function acceptCodexVersion(s: Store, version: string, replace = false): Promise<string[]> {
  const { setWorkspaceSettings, workspaceSettings } = await load();
  check(VERSION.test(version), 'Give an exact Codex version such as 0.168.0');
  return s.tx(() => {
    check(s.acts(s.requireActor()), 'Only a human accepts a Codex version', 3);
    const before = accepted(workspaceSettings(s)), next = { codex_versions: replace ? [version] : before.includes(version) ? before : [...before, version] };
    return accepted(setWorkspaceSettings(s, next as Parameters<typeof setWorkspaceSettings>[1]));
  });
}
export const versionCommands: Record<string, Command> = {
  versions: { options: [], readonly: true, async run(s, input) { input.end(); return { accepted: accepted((await load()).workspaceSettings(s)) }; } },
  accept: { options: ['replace'], async run(s, input) { const version = input.word('version'); input.end(); return { accepted: await acceptCodexVersion(s, version, input.flag('replace')) }; } },
};
