// The extensions that ship with sassato, and how their models work together: the only place of the core that names one.
import type { Extension } from '../extension.js';
import type { Models } from '../models.js';
import { claude } from './claude/index.js';
import { codex } from './codex/index.js';

export const EXTENSIONS: readonly Extension[] = [codex, claude];

export const usualModels: Models = {
  families: {
    astra: codex.families.astra,
    fable: claude.families.fable,
    opus: claude.families.opus,
    sol: codex.families.sol,
    sonnet: claude.families.sonnet,
    terra: codex.families.terra,
    haiku: claude.families.haiku,
  },
  reserved: { ui: ['astra'], decisions: ['fable'] },
  preferences: {
    engine: [['opus', 'sonnet'], ['opus', 'opus'], ['opus', 'opus']],
    studio: [['sonnet', 'opus'], ['opus', 'sonnet'], ['opus', 'opus']],
    service: [['sonnet', 'opus'], ['opus', 'sonnet'], ['opus', 'opus']],
    scripts: [['sonnet', 'opus'], ['opus', 'sol'], ['opus', 'sol']],
    sassato: [['sol', 'opus'], ['opus', 'sol'], ['opus', 'sol']],
    docs: [['sonnet', 'opus'], ['sonnet', 'opus'], ['opus', 'sonnet']],
    'review-claude': [['sol', 'astra'], ['astra', 'sol'], ['astra', 'sol']],
    'review-codex': [['opus', 'fable'], ['opus', 'fable'], ['opus', 'fable']],
    diagnosis: [['sol', 'astra'], ['sol', 'astra'], ['astra', 'sol']],
    research: [['sol', 'astra'], ['astra', 'sol'], ['astra', 'sol']],
    design: [['astra', 'opus'], ['astra', 'opus'], ['astra', 'opus']],
  },
};

/** The agents of a new workspace that was given no team. */
export const usualTeam = [{ name: 'builder', provider: claude.id }, { name: 'reviewer', provider: codex.id }];
