import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFile, runInline, device, planDevice } from './helpers.js';

test('scenario 05: driver reload recreates mappings, refreshes BAR cache and restarts queue', () => {
  const report = runFile('05-driver-reload.json');

  assert.equal(report.verdict.status, 'warn');
  assert.deepEqual(
    report.erroneousAccesses.map((item) => item.kind).sort(),
    ['stale_bar_generation', 'stale_dma_generation'],
  );

  const ep0 = device(report, 'ep0');
  assert.equal(ep0.availability, 'available');
  assert.equal(ep0.driverBound, true);
  assert.equal(ep0.driverGeneration, 1);
  assert.equal(ep0.epoch, 1);

  const driverActions = report.recoveryActions
    .filter((action) => action.kind === 'driver_event')
    .map((action) => action.action);
  assert.ok(driverActions.includes('remove'));
  assert.ok(driverActions.includes('reload'));
  assert.ok(driverActions.includes('bar_cache_refresh'));
  assert.ok(driverActions.includes('queue_start'));

  const oldMapping = ep0.mappings.find((mapping) => mapping.id === 'dma-rel-old');
  const newMapping = ep0.mappings.find((mapping) => mapping.id === 'dma-rel-new');
  assert.equal(oldMapping.state, 'unmapped');
  assert.equal(newMapping.state, 'active');
  assert.equal(newMapping.generation, 1);

  const queue = report.queues.find((item) => item.id === 'q-drv');
  assert.equal(queue.stale, false);
  assert.equal(queue.running, true);

  const plan = planDevice(report, 'ep0');
  assert.ok(plan.steps.every((step) => step.status === 'done' || step.status === 'not_required'));
  assert.equal(report.requiredRecoveryActions.length, 0);
  assert.equal(report.summary.unresolvedResidualMappings, 0);
});

test('driver remove then reload increments driver generation and rebinds', () => {
  const report = runInline([
    { type: 'driver_event', deviceId: 'ep0', action: 'remove' },
    { type: 'driver_event', deviceId: 'ep0', action: 'reload' },
  ], { queues: [], mappings: [] });

  const ep0 = device(report, 'ep0');
  assert.equal(ep0.driverBound, true);
  assert.equal(ep0.driverGeneration, 1);
  assert.equal(ep0.availability, 'available');
  assert.equal(report.verdict.status, 'pass');
});

test('driver remove without rebind makes the device unavailable', () => {
  const report = runInline([
    { type: 'aer_error', deviceId: 'ep0', severity: 'non_fatal', code: 'unsupported_request' },
    { type: 'reset', deviceId: 'ep0', method: 'flr', outcome: 'succeeded' },
    { type: 'driver_event', deviceId: 'ep0', action: 'remove' },
  ], { queues: [], mappings: [] });

  assert.equal(device(report, 'ep0').availability, 'unavailable');
  assert.equal(device(report, 'ep0').driverBound, false);
  assert.equal(report.verdict.status, 'fail');
  const rebind = report.requiredRecoveryActions.find((item) => item.stepKey === 'rebind_driver');
  assert.ok(rebind);
});
