import { performance } from 'node:perf_hooks';
import { usagePilot } from './report.mjs';

const records = Array.from({ length: 10_000 }, (_, i) => ({
  record: 'call', provider: 'claude', response: `synthetic-bench-${i}`, run: 'synthetic-bench-run', session: 'S1',
  phase: 'edit', tool: 'edit', observed_model: 'synthetic-model', observed_effort: 'high', repair_of: null,
  usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 7 },
}));
const enabled = {
  enabled: true, records, reviews: [],
  taskStats: { tasks: [{ task: 'T1', role: 'synthetic-builder', provider: 'claude', model: 'synthetic-model',
    category: 'sassato', size: 'small', reopenings: 0 }] },
  reportingStats: { pulls: [], tasks: [{ task: 'T1', disposition: 'work', requested_effort: 'high', configured_effort: 'medium',
    pulls: ['example/project#1'], verdict_count: 0, verdicts: [], executions: [{ provider: 'claude', session: 'S1',
      run: 'synthetic-bench-run', claim: 'E1', role: 'synthetic-builder', effort: 'low' }] }] },
};
const disabled = { ...enabled, enabled: false };

function meanMs(input, iterations) {
  let observed = 0;
  const start = performance.now();
  for (let i = 0; i < iterations; i++) observed += usagePilot(input).coverage?.attributed ?? 0;
  const elapsed = performance.now() - start;
  if (observed !== (input.enabled ? iterations * records.length : 0)) throw new Error('Pilot measurement missed calls');
  return elapsed / iterations;
}

const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
meanMs(enabled, 3);
meanMs(disabled, 10_000);
const measurements = Array.from({ length: 5 }, () => ({ disabled: meanMs(disabled, 10_000), enabled: meanMs(enabled, 4) }));
const baseline = median(measurements.map(run => run.disabled));
const elapsed = median(measurements.map(run => run.enabled));
console.log(JSON.stringify({ records: records.length, sample_batches: measurements.length, disabled_ms_per_batch: baseline,
  enabled_ms_per_batch: elapsed, additional_us_per_record: (elapsed - baseline) * 1000 / records.length }, null, 2));
