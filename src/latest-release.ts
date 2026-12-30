// `sassato version --latest`: asks GitHub for the newest release, only when a person runs it.
import { check, fail } from './errors.js';

export interface LatestRelease { installed: string; latest: string | null; newer: boolean }
const REPOSITORY = 'smithable/sassato', WAIT_MS = 10_000;

export function isNewer(latest: string, installed: string): boolean {
  const [a, b] = [latest, installed].map(version => version.split('.').map(Number)), at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at] > b[at];
}
export async function latestRelease(installed: string, ask: typeof fetch = fetch): Promise<LatestRelease> {
  let response: Response;
  try { response = await ask(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'sassato' }, signal: AbortSignal.timeout(WAIT_MS) }); }
  catch { return fail('GitHub did not answer, so the newest version is not known', 4); }
  if (response.status === 404) return { installed, latest: null, newer: false };
  check(response.ok, `GitHub answered ${response.status}, so the newest version is not known`, 4);
  const tag = (await response.json().catch(() => null) as { tag_name?: unknown } | null)?.tag_name;
  const latest = typeof tag === 'string' ? /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1] : undefined;
  check(latest, 'GitHub named no version that can be read', 4);
  return { installed, latest, newer: isNewer(latest, installed) };
}
export function renderLatest({ installed, latest, newer }: LatestRelease): string {
  if (!latest) return `Installed: ${installed}. No release is published yet.`;
  if (!newer) return `Installed: ${installed}. The newest release is ${latest}: nothing to update.`;
  return `Installed: ${installed}. Newest: ${latest}. How to update, the backup first: https://github.com/${REPOSITORY}#update`;
}
