#!/usr/bin/env node
/**
 * Renders a run as markdown: one row per action, docs / round trips / p95 per scale.
 *
 *   node perf/harness/table.js --label baseline [--file-suffix -list_] [--pollers]
 */
const fs = require('fs');
const path = require('path');
const { ROOT, parseArgs } = require('./common');

const SCALES = ['1k', '10k', '100k'];

function load(label, name) {
  const file = path.join(ROOT, 'perf/results', label, `${name}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function requests(label, suffix) {
  const runs = Object.fromEntries(SCALES.map((scale) => [scale, load(label, `${scale}${suffix}`)]));
  const names = [];
  for (const run of Object.values(runs)) {
    for (const result of run?.results ?? []) {
      if (!names.includes(result.name)) names.push(result.name);
    }
  }
  const header = SCALES.map((scale) => `${scale} docs / keys / rt / p95 ms`).join(' | ');
  const lines = [`| action | ${header} |`, `|---|${SCALES.map(() => '---').join('|')}|`];
  for (const name of names) {
    const cells = SCALES.map((scale) => {
      const result = runs[scale]?.results.find((item) => item.name === name);
      return result
        ? `${result.docsExamined} / ${result.keysExamined} / ${result.roundTrips} / ${result.latency.p95.toFixed(1)}`
        : '';
    });
    lines.push(`| ${name} | ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

function pollers(label) {
  const lines = [
    '| scale | ops/min | docs/min | keys/min | server ms/min | planning ms/min | round trips/min |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const scale of SCALES) {
    const run = load(label, `pollers-${scale}`);
    if (!run) continue;
    const t = run.totals;
    lines.push(
      `| ${scale} | ${t.opsPerMin.toFixed(1)} | ${Math.round(t.docsPerMin)} | ${Math.round(t.keysPerMin)} | ${t.millisPerMin.toFixed(1)} | ${t.planningMsPerMin.toFixed(1)} | ${t.roundTripsPerMin.toFixed(1)} |`,
    );
  }
  return lines.join('\n');
}

const args = parseArgs();
console.log(args.pollers ? pollers(args.label) : requests(args.label, args['file-suffix'] ?? ''));
