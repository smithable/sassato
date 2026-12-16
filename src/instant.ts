import { check } from './errors.js';

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export function strictInstant(value: string, label: string): string {
  const [y, m, d] = value.slice(0, 10).split('-').map(Number), day = new Date(0); day.setUTCFullYear(y!, m! - 1, d!);
  check(INSTANT.test(value) && Number.isFinite(Date.parse(value)) && day.getUTCMonth() === m! - 1 && day.getUTCDate() === d,
    `${label} needs an ISO instant with Z or an offset, such as 2027-01-15T12:00:00Z`);
  return new Date(Date.parse(value)).toISOString();
}
