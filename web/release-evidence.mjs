// Run by a local timer: which commits are in the release that runs now. It asks the service's public health address,
// with a request that names nobody, and the local clones' own history, and writes one small file for sassato changes-page.
import { execFile } from "node:child_process";
import { open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const HEALTH = "https://smithable.ai/health";
// The answer is "ok STAMP COMMIT COMMIT …"; these are the repositories its commits are of, in that order.
export const REPOSITORIES = ["smithable/smithable-cloud", "smithable/smithable"];
const DAYS = 60, MAX_ANSWER = 400;

/** The release's commits by repository, or an error: a page that only looks like an answer proves nothing. */
export function parseHealth(text, repositories = REPOSITORIES) {
  const match = /^ok \d{14}((?: [0-9a-f]{7,40})+)\n?$/.exec(text), commits = match?.[1].trim().split(" ") ?? [];
  if (commits.length !== repositories.length) throw new Error("The health address did not name a release");
  return Object.fromEntries(repositories.map((repository, index) => [repository, commits[index]]));
}

/** The whole answer. One longer than a release line is refused, not cut to fit. */
export async function health(get = fetch, address = HEALTH) {
  const answer = await get(address, { redirect: "error", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "release-check" } });
  if (!answer.ok) throw new Error(`The health address answered ${answer.status}`);
  const parts = [];
  let size = 0;
  for await (const part of answer.body ?? []) {
    size += part.length;
    if (size > MAX_ANSWER) throw new Error("The health address answered more than a release line");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Every ancestor of the released commit since a time, over all parents. No fetch: an unknown commit, or a clone without its whole history, is an error. */
async function contained(clone, commit, since) {
  const git = async (...args) => (await exec("git", ["-C", clone, ...args], {
    timeout: 20_000, maxBuffer: 8 << 20, env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
  })).stdout.trim();
  if ((await git("rev-parse", "--is-shallow-repository")) !== "false") throw new Error("A clone does not have its whole history");
  const full = await git("rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`);
  return (await git("rev-list", `--since-as-filter=${since}`, full, "--")).split("\n");
}

/** All of it or nothing: one repository that cannot be read leaves no proof at all, also not the proof from before. */
export async function collect(clones, { read = health, at = new Date(), repositories = REPOSITORIES } = {}) {
  const checked_at = at.toISOString(), since = Math.floor(at.getTime() / 1000) - DAYS * 86_400;
  try {
    const commits = parseHealth(await read(), repositories);
    const entries = await Promise.all(Object.entries(commits).map(async ([repository, commit]) => {
      if (!clones[repository]) throw new Error(`No clone is named for ${repository}`);
      return [repository, await contained(clones[repository], commit, since)];
    }));
    return { version: 1, checked_at, proven: true, history_from: new Date(since * 1000).toISOString(), repositories: Object.fromEntries(entries) };
  } catch (error) {
    // The reason goes to the timer's own log, not into the file.
    console.error(`No release is proven: ${String(error.message).split("\n")[0].slice(0, 200)}`);
    return { version: 1, checked_at, proven: false };
  }
}

/** A reader sees the old file or the new one, never a part. */
export async function write(path, value) {
  const part = join(dirname(path), `.release-evidence-${process.pid}`);
  try {
    const file = await open(part, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(part, path);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/** What the environment names: "owner/name=/path/to/clone,…" in the order of the answer's commits, or the two clones of the default release. */
export function named(env) {
  const { RELEASE_EVIDENCE: path, RELEASE_HEALTH: address, RELEASE_CLONES: list, RELEASE_CLOUD_CLONE: cloud, RELEASE_ENGINE_CLONE: engine } = env;
  if (!path || !(list || (cloud && engine))) throw new Error("Set RELEASE_EVIDENCE, and RELEASE_CLONES or both RELEASE_CLOUD_CLONE and RELEASE_ENGINE_CLONE");
  if (Boolean(list) !== Boolean(address)) throw new Error("Set RELEASE_CLONES and RELEASE_HEALTH together");
  const pairs = list ? list.split(",").map((pair) => /^([^=\s]+\/[^=\s]+)=(\/.+)$/.exec(pair.trim())?.slice(1)) : [[REPOSITORIES[0], cloud], [REPOSITORIES[1], engine]];
  if (!pairs.every(Boolean)) throw new Error("RELEASE_CLONES takes owner/name=/path/to/clone, separated by commas");
  const clones = Object.fromEntries(pairs.map(([repository, clone]) => [repository.toLowerCase(), clone]));
  if (Object.keys(clones).length !== pairs.length) throw new Error("RELEASE_CLONES names a repository twice");
  if (address && !address.startsWith("https://")) throw new Error("RELEASE_HEALTH takes an https address");
  return { path, address, clones, repositories: Object.keys(clones) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { path, address, clones, repositories } = named(process.env);
  const value = await collect(clones, { repositories, read: () => health(fetch, address) });
  await write(path, value);
  if (!value.proven) process.exitCode = 1;
}
