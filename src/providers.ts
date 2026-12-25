import { CLAUDE_MODEL_ID } from './claude-model.js';

/** What sassato can do with a provider's program. A provider that is not here can have roles and models, but is started by hand. */
interface Provider { name: string; supervised: boolean; advisor: boolean; exact?: RegExp }
export const PROVIDERS: Record<string, Provider> = {
  claude: { name: 'Claude', supervised: true, advisor: true, exact: CLAUDE_MODEL_ID },
  codex: { name: 'Codex', supervised: true, advisor: false, exact: /^gpt-\d/ },
  gemini: { name: 'Gemini', supervised: false, advisor: false },
};
export const providerNamed = (provider: string | null | undefined): Provider | undefined => provider && Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
const named = (keep: (provider: Provider) => boolean) => Object.values(PROVIDERS).filter(keep).map(({ name }) => name).join(' and ');
export const supervisedNames = (): string => named(({ supervised }) => supervised);
export const advisedNames = (): string => named(({ advisor }) => advisor);
