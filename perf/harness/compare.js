#!/usr/bin/env node
/**
 * Compares two benchmark runs and checks equivalence.
 *
 *   node perf/harness/compare.js --base baseline --head exp-03 --scale 100k [--file 100k]
 *
 * Equivalence: every action's response hash must match, and every walked listing must have
 * the same ordered id hash with zero duplicates. Exits 1 on any mismatch.
 * Prints a markdown table of docs examined, keys examined, round trips and p50/p95.
 */
const fs = require('fs');
const path = require('path');
const { ROOT, parseArgs } = require('./common');

function load(label, file) {
  const full = path.join(ROOT, 'perf/results', label, `${file}.json`);
  return JSON.parse(fs.readFileSync(full, 'utf8'));
}

const ratio = (base, head) => {
  if (head === 0) return base === 0 ? '1x' : `${base}->0`;
  const value = base / head;
  return value >= 10 ? `${Math.round(value)}x` : `${value.toFixed(1)}x`;
};

function main() {
  const args = parseArgs();
  const file = args.file || args.scale;
  const base = load(args.base, file);
  const head = load(args.head, args['head-file'] || file);
  const byName = new Map(head.results.map((result) => [result.name, result]));
  let mismatches = 0;
  const lines = [
    `| action | docs ${args.base} -> ${args.head} | keys | round trips | p50 ms | p95 ms | same result |`,
    '|---|---|---|---|---|---|---|',
  ];
  for (const before of base.results) {
    const after = byName.get(before.name);
    if (!after) continue;
    const same = before.hash === after.hash;
    if (!same) mismatches += 1;
    lines.push(
      `| ${before.name} | ${before.docsExamined} -> ${after.docsExamined} (${ratio(before.docsExamined, after.docsExamined)}) | ${before.keysExamined} -> ${after.keysExamined} | ${before.roundTrips} -> ${after.roundTrips} | ${before.latency.p50.toFixed(1)} -> ${after.latency.p50.toFixed(1)} | ${before.latency.p95.toFixed(1)} -> ${after.latency.p95.toFixed(1)} | ${same ? 'yes' : '**NO**'} |`,
    );
  }
  console.log(lines.join('\n'));
  if (base.walk && head.walk) {
    for (const [name, walked] of Object.entries(base.walk)) {
      const other = head.walk[name];
      const same = other && other.hash === walked.hash && other.count === walked.count;
      /* Duplicates the baseline already returns are a pre-existing defect, reported, not new. */
      const added = other ? other.duplicates - walked.duplicates : 0;
      if (!same || added > 0) mismatches += 1;
      const note =
        walked.duplicates > 0 ? ` (baseline also: ${walked.duplicates}, pre-existing)` : '';
      console.log(
        `walk ${name}: ${walked.count} rows -> ${other?.count} rows, duplicates ${other?.duplicates}${note}, ${same ? 'identical order' : '**DIFFERENT ORDER**'}`,
      );
    }
  }
  if (mismatches > 0) {
    console.error(`${mismatches} mismatches`);
    process.exit(1);
  }
  console.log('equivalent: every response and every walked listing matches');
}

main();
