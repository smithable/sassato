import { shipped } from '../shipped.js';
import type { Extension } from '../../extension.js';
import { CLAUDE_MODEL_ID } from './model.js';
import { claudeSession } from './session.js';

export const claude: Extension = {
  id: 'claude', name: 'Claude', session: claudeSession, exact: CLAUDE_MODEL_ID, usage: shipped('claude-usage.mjs'),
  modelNamed(words) {
    const [, family, major, minor] = /^(?:claude )?(opus|sonnet|haiku|fable)(?: (\d+)(?:\.(\d+))?)?$/.exec(words) ?? [];
    return major ? `claude-${family}-${major}${minor ? `-${minor}` : ''}` : family;
  },
  families: {
    fable: { provider: 'claude', models: ['claude-fable', 'claude-fable-*'], tier: 'tier-1' },
    opus: { provider: 'claude', models: ['claude-opus', 'claude-opus-*'], does: ['standard', 'core'], tier: 'tier-2' },
    sonnet: { provider: 'claude', models: ['claude-sonnet', 'claude-sonnet-*'], does: ['light'], tier_with: { opus: 'tier-3' } },
    haiku: { provider: 'claude', models: ['claude-haiku', 'claude-haiku-*'] },
  },
};
