import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { projectRoot, scenarioPath } from './helpers.js';

const cliPath = new URL('../src/cli.js', import.meta.url).pathname;

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

test('CLI validates every shipped scenario and emits parseable JSON', () => {
  const expectations = {
    '01-correctable-only.json': 'pass',
    '02-nonfatal-stale-dma.json': 'warn',
    '03-fatal-reset-failure-escalation.json': 'warn',
    '04-hotplug-old-bar.json': 'warn',
    '05-driver-reload.json': 'warn',
    '06-reset-failure-unresolved.json': 'fail',
  };

  for (const [fileName, expectedVerdict] of Object.entries(expectations)) {
    const result = runCli([scenarioPath(fileName)]);
    assert.equal(result.status, 0, `${fileName} crashed: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.verdict.status, expectedVerdict, `${fileName} verdict`);
    assert.equal(report.mode, 'simulation-only (no real PCIe device access)');
  }
});

test('CLI --demo runs the headline non-fatal stale-DMA scenario', () => {
  const result = runCli(['--demo']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.scenario.name, '02-nonfatal-stale-dma');
  assert.equal(report.summary.erroneousAccesses, 4);
  assert.equal(report.summary.residualMappings, 2);
});

test('CLI --format text renders the Chinese human-readable report', () => {
  const result = runCli([scenarioPath('01-correctable-only.json'), '--format', 'text']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PCIe AER 恢复验证报告/);
  assert.match(result.stdout, /不访问任何真实 PCIe 设备/);
  assert.match(result.stdout, /设备可用状态/);
});

test('CLI --help prints usage', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /--strict/);
});

test('CLI --strict exits 1 only for fail verdicts', () => {
  const failing = runCli([scenarioPath('06-reset-failure-unresolved.json'), '--strict']);
  assert.equal(failing.status, 1);
  const passing = runCli([scenarioPath('01-correctable-only.json'), '--strict']);
  assert.equal(passing.status, 0);
});

test('CLI exits non-zero for a missing scenario file', () => {
  const result = runCli([`${projectRoot}/scenarios/does-not-exist.json`]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pcie-aer-validate:/);
});
