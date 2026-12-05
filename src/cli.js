#!/usr/bin/env node
// Command line entry: validate a scenario JSON file or run the built-in demo.
//
//   node src/cli.js scenarios/02-nonfatal-stale-dma.json
//   node src/cli.js --demo --format text
//   node src/cli.js scenario.json --strict   (exit 1 on verdict=fail)

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validateScenario, formatText } from './index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

function parseArgs(argv) {
  const args = { format: 'json', strict: false, demo: false, file: null };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--demo') args.demo = true;
    else if (arg === '--strict') args.strict = true;
    else if (arg === '--format') args.format = argv[++i] ?? 'json';
    else if (arg.startsWith('--format=')) args.format = arg.split('=')[1];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else positional.push(arg);
  }
  args.file = positional[0] ?? null;
  return args;
}

const HELP = `pcie-aer-validate — PCIe AER recovery simulator (no real PCIe access)

Usage:
  node src/cli.js <scenario.json> [--format json|text] [--strict]
  node src/cli.js --demo [--format json|text]

Options:
  --demo              Run the built-in non-fatal AER + stale DMA/BAR scenario.
  --format json|text  Output machine-readable JSON (default) or human text.
  --strict            Exit with code 1 when the report verdict is "fail".
  -h, --help          Show this help.

Scenarios live in scenarios/*.json. See README.md for the event schema.`;

async function loadScenario(args) {
  if (args.demo) {
    const demoPath = path.join(projectRoot, 'scenarios', '02-nonfatal-stale-dma.json');
    return JSON.parse(await readFile(demoPath, 'utf8'));
  }
  if (!args.file) {
    process.stderr.write('Error: provide a scenario JSON path or use --demo.\n\n');
    process.stderr.write(HELP + '\n');
    process.exit(2);
  }
  const resolved = path.isAbsolute(args.file) ? args.file : path.resolve(process.cwd(), args.file);
  return JSON.parse(await readFile(resolved, 'utf8'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP + '\n');
    return;
  }
  const scenario = await loadScenario(args);
  const report = validateScenario(scenario);
  if (args.format === 'text') {
    process.stdout.write(formatText(report) + '\n');
  } else {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }
  if (args.strict && report.verdict.status === 'fail') {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`pcie-aer-validate: ${error?.stack ?? error}\n`);
  process.exit(1);
});
