import type { Extension } from '../../extension.js';
import { shipped } from '../shipped.js';
import { codexSession } from './session.js';
import { versionCommands, versions } from './versions.js';

export const codex: Extension = {
  id: 'codex', name: 'Codex', session: codexSession, exact: /^gpt-\d/, usage: shipped('codex-usage.mjs'),
  modelNamed(words) {
    const [, family, version] = /^(?:gpt )?(astra|sol) (\d+(?:\.\d+)?)$/.exec(words) ?? [];
    return family && `gpt-${version}-${family}`;
  },
  families: {
    astra: { provider: 'codex', models: ['gpt-*-astra'], does: ['review'], tier: 'tier-1' },
    sol: { provider: 'codex', models: ['gpt-*-sol'], does: ['review'], tier: 'tier-2' },
    terra: { provider: 'codex', models: ['gpt-*-terra'], does: ['review'], tier: 'tier-3' },
  },
  settings: { codex_versions: versions },
  commands: {
    ...versionCommands,
    round: {
      options: ['force', 'model', 'keep'],
      async run(s, input) {
        input.end();
        const round = await (await import('./round.js')).codexRound(s, { force: input.flag('force'), model: input.text('model'), keep: input.flag('keep') });
        if (round.status === 'failed') input.exit(4);
        return round;
      },
    },
  },
  help: [
    'codex versions | codex accept VERSION [--replace] --as HUMAN (the Codex CLI versions launch accepts)',
    'codex round [--force] [--model M] [--keep] --as HUMAN (a probe role tries the watched start once per Codex version)',
  ],
};
