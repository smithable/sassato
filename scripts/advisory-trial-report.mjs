#!/usr/bin/env node
// Read a private evidence bundle and print only aggregate results.
import { readFileSync } from 'node:fs';
import { usageTrialReport } from '../dist/usage-trial.js';

if (process.argv.length !== 3) {
  process.stderr.write('Usage: node scripts/advisory-trial-report.mjs PRIVATE_EVIDENCE.json\n');
  process.exitCode = 2;
} else {
  try {
    const raw = readFileSync(process.argv[2], 'utf8');
    let evidence;
    try { evidence = JSON.parse(raw); } catch { throw new Error('Evidence file must contain valid JSON'); }
    const report = usageTrialReport(evidence);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } catch (error) {
    process.stderr.write(`Cannot prepare the advisory report: ${error.message}\n`);
    process.exitCode = 2;
  }
}
