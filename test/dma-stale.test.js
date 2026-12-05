import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFile, runInline, device, planDevice, countKinds } from './helpers.js';

test('scenario 02: late DMA and stale BAR accesses are detected with full evidence', () => {
  const report = runFile('02-nonfatal-stale-dma.json');

  assert.equal(report.verdict.status, 'warn');
  assert.equal(report.summary.erroneousAccesses, 4);
  assert.deepEqual(countKinds(report.erroneousAccesses), {
    stale_dma_generation: 2,
    stale_bar_generation: 1,
    stale_dma_use_after_unmap: 1,
  });

  const lateOne = report.erroneousAccesses.find((item) => item.requestId === 'req-late-1');
  assert.equal(lateOne.kind, 'stale_dma_generation');
  assert.equal(lateOne.late, true);
  assert.equal(lateOne.crossedReset, true);
  assert.equal(lateOne.evidence.mappingGeneration, 0);
  assert.equal(lateOne.evidence.deviceEpoch, 1);

  const lateThree = report.erroneousAccesses.find((item) => item.requestId === 'req-late-3');
  assert.equal(lateThree.kind, 'stale_dma_use_after_unmap');
  assert.equal(lateThree.evidence.mappingState, 'unmapped');
  assert.equal(lateThree.evidence.backingRecycled, true);
  assert.equal(lateThree.evidence.backingId, 'page-old-1');

  const staleBar = report.erroneousAccesses.find((item) => item.kind === 'stale_bar_generation');
  assert.equal(staleBar.queueId, 'q0');
  assert.equal(staleBar.evidence.cachedGeneration, 0);
  assert.equal(staleBar.evidence.currentGeneration, 1);
  assert.equal(staleBar.evidence.cachedBase, '0xf0000000');

  // Residual mappings are recorded and then cleaned by unmap events.
  assert.equal(report.residualMappings.length, 2);
  assert.equal(report.summary.unresolvedResidualMappings, 0);
  assert.ok(report.residualMappings.every((item) => item.resolved === true));
  const oldMappingResidual = report.residualMappings.find((item) => item.mappingId === 'dma-old-1');
  assert.equal(oldMappingResidual.kind, 'stale_generation_after_reset');

  // Final state is fully recovered.
  const ep0 = device(report, 'ep0');
  assert.equal(ep0.availability, 'available');
  assert.equal(ep0.state, 'recovered');
  assert.equal(ep0.epoch, 1);
  assert.equal(ep0.mappings.find((m) => m.id === 'dma-old-1').state, 'unmapped');
  const newMapping = ep0.mappings.find((m) => m.id === 'dma-new-1');
  assert.equal(newMapping.state, 'active');
  assert.equal(newMapping.generation, 1);
  const queue = report.queues.find((q) => q.id === 'q0');
  assert.equal(queue.stale, false);
  assert.equal(queue.running, true);

  const plan = planDevice(report, 'ep0');
  assert.ok(plan.steps.every((step) => step.status === 'done' || step.status === 'not_required'));
  assert.equal(report.requiredRecoveryActions.length, 0);

  const ledger = report.recoveryActions.map((action) =>
    `${action.kind}:${action.action}${action.method ? `:${action.method}` : ''}:${action.outcome}`);
  assert.ok(ledger.includes('reset:reset:flr:succeeded'));
  assert.ok(ledger.includes('dma_unmap:dma_unmap:succeeded'));
  assert.ok(ledger.includes('memory_recycle:memory_recycle:applied'));
  assert.ok(ledger.some((entry) => entry.startsWith('driver_event:queue_drain')));
});

test('incomplete recovery leaves unresolved residuals and concrete required actions', () => {
  const report = runInline([
    { type: 'aer_error', deviceId: 'ep0', severity: 'non_fatal', code: 'bad_tlp' },
    { type: 'dma_request', requestId: 'late-old', phase: 'enqueue', deviceId: 'ep0', mappingId: 'm0', queueId: 'q0' },
    { type: 'reset', deviceId: 'ep0', method: 'flr', outcome: 'succeeded' },
    { type: 'dma_request', requestId: 'late-old', phase: 'execute', mappingId: 'm0' },
    { type: 'bar_access', queueId: 'q0', bar: 0, offset: 64, width: 4 },
  ]);

  assert.equal(report.verdict.status, 'fail');
  assert.equal(device(report, 'ep0').availability, 'recovering');

  const kinds = report.erroneousAccesses.map((item) => item.kind);
  assert.ok(kinds.includes('stale_dma_generation'));
  assert.ok(kinds.includes('stale_bar_generation'));

  const residual = report.residualMappings.find((item) => item.mappingId === 'm0');
  assert.ok(residual);
  assert.equal(residual.resolved, false);
  assert.equal(report.summary.unresolvedResidualMappings, 1);

  const requiredKeys = report.requiredRecoveryActions.map((item) => item.stepKey);
  for (const key of ['quiesce_queues', 'teardown_dma_mappings', 'refresh_bar_caches', 'restart_queues', 'drain_late_requests']) {
    assert.ok(requiredKeys.includes(key), `expected required step ${key}, got ${requiredKeys.join(', ')}`);
  }

  const plan = planDevice(report, 'ep0');
  assert.equal(plan.steps.find((step) => step.key === 'teardown_dma_mappings').status, 'missing');
  assert.equal(plan.steps.find((step) => step.key === 'refresh_bar_caches').status, 'missing');
});
