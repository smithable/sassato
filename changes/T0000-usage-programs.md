- **Added:** any provider's limits can be read: `workspace set --providers JSON` names a program that prints how much is
  used, and `provider check NAME` tries it. The readers for Claude and Codex are such programs now, in `extensions/`.
  See `docs/providers.md`.
