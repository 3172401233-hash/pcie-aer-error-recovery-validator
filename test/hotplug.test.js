import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFile, runInline, device } from './helpers.js';

test('scenario 04: hot-unplug blocks old BAR/DMA access and replug with new BAR recovers', () => {
  const report = runFile('04-hotplug-old-bar.json');

  assert.equal(report.verdict.status, 'warn');
  const kinds = report.erroneousAccesses.map((item) => item.kind);
  for (const kind of [
    'bar_access_removed',
    'dma_to_removed_device',
    'stale_bar_generation',
    'stale_dma_generation',
  ]) {
    assert.ok(kinds.includes(kind), `expected finding ${kind}, got ${kinds.join(', ')}`);
  }

  const removedBar = report.erroneousAccesses.find((item) => item.kind === 'bar_access_removed');
  assert.equal(removedBar.queueId, 'q-old');
  assert.match(removedBar.detail, /hot-unplugged/);

  const removedDma = report.erroneousAccesses.find((item) => item.kind === 'dma_to_removed_device');
  assert.equal(removedDma.requestId, 'req-hp-old');

  const staleBar = report.erroneousAccesses.find((item) => item.kind === 'stale_bar_generation');
  assert.equal(staleBar.evidence.cachedBase, '0xf0000000');
  assert.equal(staleBar.evidence.currentBase, '0xf2000000');
  assert.equal(staleBar.evidence.cachedGeneration, 0);
  assert.equal(staleBar.evidence.currentGeneration, 1);

  const ep0 = device(report, 'ep0');
  assert.equal(ep0.availability, 'available');
  assert.equal(ep0.present, true);
  assert.equal(ep0.instance, 1);
  assert.equal(ep0.bdf, '0000:01:00.1');
  const bar0 = ep0.bars.find((bar) => bar.index === 0);
  assert.equal(bar0.base, '0xf2000000');
  assert.equal(bar0.generation, 1);

  const queue = report.queues.find((item) => item.id === 'q-old');
  assert.equal(queue.stale, false);
  assert.equal(queue.running, true);

  // Two residual records for the same old mapping: one on removal, one after replug.
  assert.equal(report.residualMappings.length, 2);
  assert.ok(report.residualMappings.every((item) => item.resolved));
  assert.ok(report.residualMappings.some((item) => item.kind === 'active_mapping_on_removed_device'));
  assert.ok(report.residualMappings.some((item) => item.kind === 'stale_generation_after_hotplug'));
  assert.equal(report.requiredRecoveryActions.length, 0);
});

test('hot-unplug without replug yields removed availability and unresolved residual mapping', () => {
  const report = runInline([
    { type: 'hotplug', deviceId: 'ep0', action: 'unplug', slot: 'slot-1' },
    { type: 'bar_access', queueId: 'q0', bar: 0, offset: 16, width: 4 },
    { type: 'dma_request', requestId: 'req-after-unplug', phase: 'execute', mappingId: 'm0' },
  ]);

  assert.equal(device(report, 'ep0').availability, 'removed');
  assert.equal(device(report, 'ep0').state, 'removed');
  assert.equal(report.verdict.status, 'fail');

  const kinds = report.erroneousAccesses.map((item) => item.kind);
  assert.ok(kinds.includes('bar_access_removed'));
  assert.ok(kinds.includes('dma_to_removed_device'));

  const residual = report.residualMappings.find((item) => item.mappingId === 'm0');
  assert.ok(residual);
  assert.equal(residual.kind, 'active_mapping_on_removed_device');
  assert.equal(residual.resolved, false);
  assert.equal(report.summary.unresolvedResidualMappings, 1);

  const barFinding = report.erroneousAccesses.find((item) => item.kind === 'bar_access_removed');
  assert.equal(barFinding.severity, 'critical');
});

test('hotplug action aliases (remove/add) are accepted', () => {
  const report = runInline([
    { type: 'hotplug', deviceId: 'ep0', action: 'remove' },
    { type: 'hotplug', deviceId: 'ep0', action: 'add', bdf: '0000:01:00.9' },
    { type: 'driver_event', deviceId: 'ep0', action: 'probe' },
  ], { queues: [], mappings: [] });

  const ep0 = device(report, 'ep0');
  assert.equal(ep0.present, true);
  assert.equal(ep0.instance, 1);
  assert.equal(ep0.bdf, '0000:01:00.9');
  assert.equal(ep0.driverBound, true);
  assert.equal(ep0.availability, 'available');
});
