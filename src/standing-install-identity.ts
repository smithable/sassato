import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { check } from './errors.js';

export const SASSATO_INSTALL_REPOSITORY = 'smithable/sassato';
export const INSTALL_COMMIT = /^[a-f0-9]{40}$/;
export const INSTALL_BUILD = /^[a-f0-9]{16}$/;
export function installerEnvironment(): NodeJS.ProcessEnv {
  const home = userInfo().homedir;
  return { HOME: home, PATH: [dirname(process.execPath), '/usr/bin', '/bin', join(home,'.local','bin')].join(delimiter), LANG: 'C.UTF-8' };
}

export function coordinationIdentity(file: string): string {
  const canonical = realpathSync(file), stat = statSync(canonical,{bigint:true});
  check(stat.isFile(), 'Standing grants require a file-backed coordination database', 4);
  return createHash('sha256').update(JSON.stringify([canonical,String(stat.dev),String(stat.ino)])).digest('hex');
}

export interface InstalledSassato { root: string; commit: string; build: string; coordination?: string }

/** Where the installed package stands. It asks npm, which can take seconds: never inside a transaction. */
export function installedPackage(): string {
  const prefix = execFileSync('npm', ['prefix', '-g'], { encoding: 'utf8', env: installerEnvironment(), timeout: 5000 }).trim();
  check(isAbsolute(prefix), 'Cannot identify the installed Sassato package', 4);
  return join(prefix, 'lib/node_modules/sassato');
}

/** The build that stands there now, from its own small files. */
export function readInstalled(path: string): InstalledSassato {
  const root = realpathSync(path);
  const commit = readFileSync(join(root, 'INSTALLED_COMMIT'), 'utf8').trim();
  const info = JSON.parse(readFileSync(join(root, 'dist/build-info.json'), 'utf8'));
  check(INSTALL_COMMIT.test(commit) && typeof info.build === 'string' && INSTALL_BUILD.test(info.build),
    'Installed Sassato has no verified revision and build identity', 4);
  const marker = join(root,'INSTALLED_COORDINATION');
  const registered = lstatSync(marker,{throwIfNoEntry:false});
  const coordination = registered?.isFile() && registered.size <= 65 ? readFileSync(marker,'utf8').trim() : undefined;
  check(coordination === undefined || /^[a-f0-9]{64}$/.test(coordination),'Installed coordination identity is invalid',4);
  return { root, commit, build: info.build, coordination };
}

export function installedSassato(): InstalledSassato {
  return readInstalled(installedPackage());
}
