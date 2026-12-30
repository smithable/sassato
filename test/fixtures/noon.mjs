// T6808: a test that counts by day runs at noon by its own clock, here and in every process it starts, so midnight never falls
// into it. Import it first. The clock goes on from there; only where it starts is set, once.
const Real = Date, offset = Number(process.env.FIXTURE_CLOCK_OFFSET ??= String(new Date().setHours(12, 0, 0, 0) - Date.now()));
globalThis.Date = class Date extends Real {
  constructor(...given) { if (given.length) super(...given); else super(Real.now() + offset); }
  static now() { return Real.now() + offset; }
};
const own = `--import=${import.meta.url}`;
if (!process.env.NODE_OPTIONS?.includes(own)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${own}`.trim();
