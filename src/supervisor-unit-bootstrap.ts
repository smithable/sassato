// The first process of a generation's unit: takes the environment handed over, removes the file, becomes the program.
import { readFileSync, unlinkSync } from 'node:fs';
import { check } from './errors.js';
import type { Launch } from './supervisor-unit.js';

try {
  const file = process.argv[2];
  check(file && process.execve, 'A hand-over file and Node execve are required', 4);
  const launch = JSON.parse(readFileSync(file, 'utf8')) as Launch;
  unlinkSync(file); // before anything runs: a file that cannot be removed starts nothing
  process.execve(launch.executable, [launch.executable, ...launch.argv], launch.env);
} catch {
  process.exitCode = 4; // the error could quote the file, and the file holds tokens
}
