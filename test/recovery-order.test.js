import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFile, runInline, device, planDevice, planStep } from './helpers.js';
import { buildTopology, topoOrder, rootPortOf, ancestorChain } from '../src/topology.js';

test('scenario 03: failed FLR attempts escalate to a successful secondary bus reset', () => {
  const report = runFile('03-fatal-reset-failure-escalation.json');

  assert.equal(report.verdict.status, 'warn');
  const ep0 = device(report, 'ep0');
  assert.equal(ep0.availability, 'available');
  assert.equal(ep0.resetAttempts, 3);
  assert.equal(ep0.resetFailures, 2);

  const resets = report.recoveryActions.filter((action) => action.kind === 'reset');
  assert.deepEqual(
    resets.map((action) => [action.method, action.outcome]),
    [
      ['flr', 'failed'],
      ['flr', 'timeout'],
      ['secondary_bus_reset', 'succeeded'],
    ],
  );

  const plan = planDevice(report, 'ep0');
  const resetStep = planStep(plan, 'reset_device');
  assert.equal(resetStep.status, 'done');
  assert.match(resetStep.detail, /flr:failed/);
  assert.match(resetStep.detail, /flr:timeout/);
  assert.match(resetStep.detail, /secondary_bus_reset:succeeded/);

  assert.equal(report.requiredRecoveryActions.length, 0);
  assert.equal(report.erroneousAccesses.length, 1);
  assert.equal(report.erroneousAccesses[0].kind, 'stale_dma_generation');
  assert.deepEqual(report.reinitializationOrder.map((item) => item.deviceId), ['rp0', 'ep0']);
  assert.equal(report.reinitializationOrder[0].role, 'root-port-infrastructure');
  assert.equal(report.reinitializationOrder[1].role, 'recovery-target');
});

test('scenario 06: unresolved reset failure marks device unavailable and recommends bus reset', () => {
  const report = runFile('06-reset-failure-unresolved.json');

  assert.equal(report.verdict.status, 'fail');
  assert.equal(device(report, 'ep0').availability, 'unavailable');
  assert.equal(device(report, 'ep0').state, 'reset-failed');

  const plan = planDevice(report, 'ep0');
  assert.equal(planStep(plan, 'reset_device').status, 'failed');

  const escalation = report.requiredRecoveryActions.find((item) => item.stepKey === 'escalate_secondary_bus_reset');
  assert.ok(escalation, 'expected secondary bus reset escalation action');
  assert.equal(escalation.action, 'reset');
  assert.equal(escalation.suggestedEvent.deviceId, 'ep0');
  assert.equal(escalation.suggestedEvent.method, 'secondary_bus_reset');

  assert.deepEqual(report.reinitializationOrder.map((item) => item.deviceId), ['rp0', 'ep0']);
});

test('reset failure escalation chain walks FLR -> bus reset -> hotplug -> driver reload', () => {
  const fatal = [{ type: 'aer_error', deviceId: 'ep0', severity: 'fatal', code: 'data_link_protocol_error' }];
  const empty = { queues: [], mappings: [] };

  const afterFlrFailure = runInline([...fatal, { type: 'reset', deviceId: 'ep0', method: 'flr', outcome: 'failed' }], empty);
  assert.ok(afterFlrFailure.requiredRecoveryActions.some((item) => item.stepKey === 'escalate_secondary_bus_reset'));

  const afterBusResetFailure = runInline([
    ...fatal,
    { type: 'reset', deviceId: 'ep0', method: 'flr', outcome: 'failed' },
    { type: 'reset', deviceId: 'ep0', method: 'secondary_bus_reset', outcome: 'failed' },
  ], empty);
  const hotplugEscalation = afterBusResetFailure.requiredRecoveryActions.find((item) => item.stepKey === 'escalate_hotplug_replug');
  assert.ok(hotplugEscalation);
  assert.equal(hotplugEscalation.action, 'hotplug');

  const afterHotplugFailure = runInline([
    ...fatal,
    { type: 'reset', deviceId: 'ep0', method: 'secondary_bus_reset', outcome: 'failed' },
    { type: 'reset', deviceId: 'ep0', method: 'hotplug_replug', outcome: 'failed' },
  ], empty);
  const reloadEscalation = afterHotplugFailure.requiredRecoveryActions.find((item) => item.stepKey === 'escalate_driver_reload');
  assert.ok(reloadEscalation);
  assert.equal(reloadEscalation.suggestedEvent.action, 'reload');

  const afterReloadFailure = runInline([
    ...fatal,
    { type: 'reset', deviceId: 'ep0', method: 'driver_reload', outcome: 'failed' },
  ], empty);
  const plan = planDevice(afterReloadFailure, 'ep0');
  assert.equal(planStep(plan, 'declare_permanent_failure').status, 'failed');
  assert.equal(device(afterReloadFailure, 'ep0').availability, 'unavailable');
});

test('secondary bus reset rotates epochs for the whole downstream subtree in topo order', () => {
  const devices = [
    { id: 'rp0', bdf: '0000:00:1c.0', type: 'root-port', driver: 'pcieport', bars: [] },
    { id: 'sw0', bdf: '0000:01:00.0', type: 'switch', parentId: 'rp0', driver: 'pcieport', bars: [] },
    { id: 'epA', bdf: '0000:02:00.0', type: 'endpoint', parentId: 'sw0', driver: 'drvA', bars: [{ index: 0, base: '0xf0000000' }] },
    { id: 'epB', bdf: '0000:02:01.0', type: 'endpoint', parentId: 'sw0', driver: 'drvB', bars: [{ index: 0, base: '0xf1000000' }] },
  ];
  const queues = [
    { id: 'qA', deviceId: 'epA', cachedBar: { index: 0 } },
    { id: 'qB', deviceId: 'epB', cachedBar: { index: 0 } },
  ];
  const mappings = [
    { id: 'mA', deviceId: 'epA', dmaAddress: '0x10000000' },
    { id: 'mB', deviceId: 'epB', dmaAddress: '0x11000000' },
  ];

  const report = runInline([
    { type: 'aer_error', deviceId: 'epA', severity: 'fatal', code: 'surprise_down' },
    { type: 'reset', deviceId: 'epA', method: 'secondary_bus_reset', outcome: 'succeeded' },
  ], { devices, queues, mappings, backingMemory: [] });

  assert.equal(device(report, 'epA').epoch, 1);
  assert.equal(device(report, 'epB').epoch, 1);
  assert.deepEqual(
    report.reinitializationOrder.map((item) => item.deviceId),
    ['rp0', 'sw0', 'epA', 'epB'],
  );
  // epB was swept by the bus reset but has no cleanup trace -> incomplete.
  assert.equal(device(report, 'epB').availability, 'recovering');
  assert.ok(report.residualMappings.some((item) => item.mappingId === 'mB' && !item.resolved));
  assert.equal(report.verdict.status, 'fail');
});

test('topology helpers order parents first and detect cycles', () => {
  const topology = buildTopology([
    { id: 'a', parentId: null },
    { id: 'b', parentId: 'a' },
    { id: 'c', parentId: 'a' },
    { id: 'd', parentId: 'b' },
  ]);
  assert.deepEqual(topoOrder(['d', 'c', 'b', 'a'], topology), ['a', 'b', 'c', 'd']);
  assert.equal(rootPortOf('d', topology), 'a');
  assert.deepEqual(ancestorChain('d', topology), ['d', 'b', 'a']);

  const cyclic = buildTopology([
    { id: 'x', parentId: 'y' },
    { id: 'y', parentId: 'x' },
  ]);
  assert.throws(() => ancestorChain('x', cyclic), /cycle/);
  assert.throws(() => buildTopology([{ id: 'x', parentId: 'missing' }]), /unknown parentId/);
  assert.throws(() => buildTopology([{ id: 'x' }, { id: 'x' }]), /Duplicate device id/);
});
