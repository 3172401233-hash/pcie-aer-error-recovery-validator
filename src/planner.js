// Recovery planner: computes per-device availability, the parent-before-child
// reinitialization order and the canonical recovery step checklist with
// reset-failure escalation.

import { ancestorChain, topoOrder } from './topology.js';

const ESCALATION_NEXT = Object.freeze({
  flr: {
    stepKey: 'escalate_secondary_bus_reset',
    action: 'reset',
    method: 'secondary_bus_reset',
    title: 'Escalate to Secondary Bus Reset (via root port/bridge)',
  },
  warm_reset: {
    stepKey: 'escalate_secondary_bus_reset',
    action: 'reset',
    method: 'secondary_bus_reset',
    title: 'Escalate to Secondary Bus Reset (via root port/bridge)',
  },
  cold_reset: {
    stepKey: 'escalate_secondary_bus_reset',
    action: 'reset',
    method: 'secondary_bus_reset',
    title: 'Escalate to Secondary Bus Reset (via root port/bridge)',
  },
  secondary_bus_reset: {
    stepKey: 'escalate_hotplug_replug',
    action: 'hotplug',
    hotplugAction: 'unplug_then_plug',
    title: 'Escalate to hot-unplug + hot-plug the device',
  },
  hotplug_replug: {
    stepKey: 'escalate_driver_reload',
    action: 'driver_event',
    driverAction: 'reload',
    title: 'Escalate to driver unbind/rebind (driver reload)',
  },
  driver_reload: {
    stepKey: 'declare_permanent_failure',
    action: 'declare_failure',
    title: 'All recovery mechanisms exhausted; mark device permanently failed',
  },
});

function queuesOf(ctx, deviceId) {
  return [...ctx.queues.values()].filter((queue) => queue.deviceId === deviceId);
}

function queueCacheFresh(device, queue) {
  for (const [index, cache] of queue.barCache.entries()) {
    const bar = device.bars.get(Number(index));
    if (!bar) return false;
    if (cache.generation !== bar.generation) return false;
  }
  return true;
}

function unresolvedResidualsFor(ctx, deviceId) {
  return ctx.residuals.filter((item) => item.deviceId === deviceId && !item.resolved);
}

function lastHotplugAction(device, action) {
  // Hotplug seqs are mirrored on the device; the action ledger carries details.
  if (action === 'unplug') return device.unplugSeq;
  if (action === 'plug') return device.plugSeq;
  return null;
}

function evaluateDeviceRaw(ctx, device) {
  const actions = ctx.actions.filter((action) => action.deviceId === device.id);
  const aer = ctx.aerEvents.filter((event) => event.deviceId === device.id);
  const hardAer = aer.filter((event) => event.severity !== 'correctable');
  const faultSeq = Math.max(
    0,
    ...hardAer.map((event) => event.seq),
    device.unplugSeq ?? 0,
  );

  const resetEntries = actions.filter((action) => action.kind === 'reset');
  const resetOkAfterFault = resetEntries.some(
    (entry) => entry.outcome === 'succeeded' && entry.seq > faultSeq,
  );
  const plugSeq = lastHotplugAction(device, 'plug');
  const unplugSeq = lastHotplugAction(device, 'unplug');
  const hotplugReplaced = Boolean(plugSeq && device.present && plugSeq > (unplugSeq ?? 0));

  const queues = queuesOf(ctx, device.id);
  const staleQueues = queues.filter((queue) => !queueCacheFresh(device, queue));
  const unresolvedResiduals = unresolvedResidualsFor(ctx, device.id);
  const lateFindings = ctx.findings.filter((finding) => finding.deviceId === device.id && finding.late);

  const checks = {
    aerReported: aer.length > 0,
    hardFault: hardAer.length > 0,
    faultSeq,
    resetEntries,
    resetOkAfterFault,
    lastResetFailed: Boolean(device.lastReset && device.lastReset.outcome !== 'succeeded'),
    queuesQuiesced: queues.length === 0
      ? null
      : actions.some(
          (action) =>
            (action.action === 'queue_stop' || action.action === 'queue_drain')
            && action.seq > faultSeq,
        ) || queues.some((queue) => queue.stopSeq !== null && queue.stopSeq > faultSeq),
    barsEnabled: [...device.bars.values()].every((bar) => bar.active),
    barCachesFresh: staleQueues.length === 0,
    mappingsClean: unresolvedResiduals.length === 0,
    mappingsRemapped: computeMappingsRemapped(ctx, device),
    driverBound: device.driverBound,
    driverResumed: isDriverResumed(device),
    queuesRunning: queues.length === 0 ? null : queues.every((queue) => queue.running),
    queuesRestarted: queues.length === 0
      ? null
      : queues.every((queue) => queue.startSeq !== null && queue.startSeq > (queue.stopSeq ?? 0)),
    lateRequestsDrained: lateFindings.length === 0
      ? null
      : queues.some((queue) => queue.drainSeq !== null
        && queue.drainSeq > Math.max(...lateFindings.map((finding) => finding.seq))),
  };

  const reasons = [];
  let availability;

  if (!device.present) {
    availability = 'removed';
    reasons.push('device is hot-unplugged with no active replacement instance');
    return { availability, state: device.state, reasons, checks, staleQueues: staleQueues.map((q) => q.id), unresolvedResiduals };
  }

  if (!device.driverBound) {
    availability = 'unavailable';
    reasons.push('driver is not bound (driver remove/unbind without probe/reload)');
    return { availability, state: device.state, reasons, checks, staleQueues: staleQueues.map((q) => q.id), unresolvedResiduals };
  }

  if (checks.lastResetFailed) {
    const supersededByHotplug = plugSeq && device.lastReset?.seq && plugSeq > device.lastReset.seq;
    if (!supersededByHotplug) {
      availability = 'unavailable';
      reasons.push(`final reset attempt (${device.lastReset.method}: ${device.lastReset.outcome}) is unresolved`);
      return { availability, state: device.state, reasons, checks, staleQueues: staleQueues.map((q) => q.id), unresolvedResiduals };
    }
  }

  if (checks.hardFault && !checks.resetOkAfterFault && !hotplugReplaced) {
    const recoveryStarted = resetEntries.length > 0
      || actions.some((action) => action.kind === 'hotplug')
      || actions.some((action) => action.kind === 'driver_event'
        && ['reset_prepare', 'remove', 'reload', 'resume'].includes(action.action));
    if (device.highestSeverity === 'fatal' || !recoveryStarted) {
      availability = 'unavailable';
      reasons.push(`${device.highestSeverity} AER not followed by a successful reset or hotplug replacement`);
    } else {
      availability = 'recovering';
      reasons.push('recovery started but no successful reset/replacement completed');
    }
    return { availability, state: device.state, reasons, checks, staleQueues: staleQueues.map((q) => q.id), unresolvedResiduals };
  }

  if (device.highestSeverity === 'correctable' && !checks.hardFault) {
    availability = 'degraded';
    reasons.push(`${device.aerCounts.correctable} correctable AER event(s) corrected by hardware; no reset required`);
    return { availability, state: device.state, reasons, checks, staleQueues: staleQueues.map((q) => q.id), unresolvedResiduals };
  }

  const pendingContext = [];
  if (unresolvedResiduals.length > 0) pendingContext.push(`${unresolvedResiduals.length} residual DMA mapping(s)`);
  if (staleQueues.length > 0) pendingContext.push(`${staleQueues.length} queue(s) with stale BAR cache`);
  if (!checks.driverResumed) pendingContext.push('driver not resumed after remove/reload');
  if (checks.queuesRestarted === false) pendingContext.push('upper queues not restarted in a stop/start cycle');
  if (checks.lateRequestsDrained === false) pendingContext.push('late stale requests not drained/quarantined');

  if (pendingContext.length > 0) {
    availability = 'recovering';
    reasons.push(`hardware recovery completed but software context is incomplete: ${pendingContext.join('; ')}`);
  } else {
    availability = 'available';
    reasons.push('recovery complete: device epoch, BAR caches, DMA mappings, driver and queues are consistent');
  }

  return { availability, state: device.state, reasons, checks, staleQueues: staleQueues.map((q) => q.id), unresolvedResiduals };
}

function isDriverResumed(device) {
  if (device.removeSeq === null) return true;
  return (device.probeSeq ?? 0) >= device.removeSeq
    || (device.resumeSeq ?? 0) > device.removeSeq;
}

function computeMappingsRemapped(ctx, device) {
  if (device.epochBumpSeqs.length === 0) return null; // no epoch transition -> remap step not applicable
  const lastBump = Math.max(...device.epochBumpSeqs);
  const mappings = [...ctx.mappings.values()].filter((mapping) => mapping.deviceId === device.id);
  const hadMappingsBeforeBump = mappings.some((mapping) => mapping.createdAtSeq < lastBump
    || (mapping.createdAtSeq === 0 && mapping.version === 1));
  if (!hadMappingsBeforeBump) return true;
  return mappings.some((mapping) => mapping.state === 'active' && mapping.generation === device.epoch);
}

function buildInfrastructureSteps(ctx, device) {
  const steps = [];
  const aerInSubtree = ctx.aerEvents.filter((event) => {
    const chain = ancestorChain(event.deviceId, ctx.topology);
    return chain.includes(device.id);
  });
  const forwardedHere = ctx.actions.some(
    (action) => action.kind === 'root_port' && action.deviceId === device.id && action.action === 'aer_forward',
  );
  steps.push({
    id: `step-${device.id}-detect_aer`,
    key: 'detect_aer',
    phase: 'detect',
    action: 'acknowledge_aer',
    title: 'Root port receives/forwards AER and keeps link context',
    status: forwardedHere || aerInSubtree.length > 0 ? 'done' : 'not_required',
    detail: forwardedHere
      ? 'root port forwarded downstream AER'
      : aerInSubtree.length > 0 ? `${aerInSubtree.length} downstream AER event(s) routed through this root port` : 'no downstream AER routed here',
  });
  steps.push({
    id: `step-${device.id}-link_check`,
    key: 'link_check',
    phase: 'link',
    action: 'link_check',
    title: 'Verify root port link is up before downstream reinit',
    status: device.linkUp ? 'done' : 'missing',
    detail: device.linkUp ? 'link reports up' : 'link is down; link training / bus reset required',
  });
  return steps;
}

function buildDeviceSteps(ctx, device, evaluation, isTarget) {
  const checks = evaluation.checks;
  const steps = [];
  const push = (step) => steps.push({ id: `step-${device.id}-${step.key}`, ...step });

  if (!isTarget) {
    return buildInfrastructureSteps(ctx, device);
  }

  const aerForDevice = ctx.aerEvents.filter((event) => event.deviceId === device.id);
  const aerInSubtree = ctx.aerEvents.filter((event) => {
    const chain = ancestorChain(event.deviceId, ctx.topology);
    return chain.includes(device.id);
  });
  const forwardedHere = ctx.actions.some(
    (action) => action.kind === 'root_port' && action.deviceId === device.id && action.action === 'aer_forward',
  );

  if (aerForDevice.length > 0 || forwardedHere || (device.type === 'root-port' && aerInSubtree.length > 0)) {
    const severities = [...new Set(aerForDevice.map((event) => event.severity))];
    push({
      key: 'detect_aer',
      phase: 'detect',
      action: 'acknowledge_aer',
      title: 'Receive and classify AER at root port / device',
      status: 'done',
      detail: aerForDevice.length > 0
        ? `${aerForDevice.length} AER event(s) on ${device.id}: ${severities.join(', ')}`
        : `root port ${device.id} forwarded ${aerInSubtree.length} downstream AER event(s)`,
    });
  } else {
    push({
      key: 'detect_aer',
      phase: 'detect',
      action: 'acknowledge_aer',
      title: 'Receive and classify AER',
      status: 'not_required',
    });
  }

  if (checks.queuesQuiesced === null) {
    push({ key: 'quiesce_queues', phase: 'quiesce', action: 'queue_stop', title: 'Quiesce upper-layer queues', status: 'not_required', detail: 'no queues attached to device' });
  } else {
    push({
      key: 'quiesce_queues',
      phase: 'quiesce',
      action: 'queue_stop',
      title: 'Stop/drain upper-layer queues before reset',
      status: checks.queuesQuiesced ? 'done' : 'missing',
      detail: checks.queuesQuiesced
        ? 'queue stop/drain observed after the fault'
        : 'queues kept submitting accesses; no stop/drain event after the fault',
    });
  }

  // Reset / replacement step plus escalation chain.
  const failedReset = checks.lastResetFailed ? device.lastReset : null;
  if (checks.resetOkAfterFault || (evaluation.availability !== 'removed' && device.plugSeq && device.present)) {
    push({
      key: 'reset_device',
      phase: 'reset',
      action: 'reset',
      title: 'Reset device and wait for readiness',
      status: 'done',
      detail: checks.resetEntries.length > 0
        ? describeResetHistory(checks.resetEntries)
        : 'recovery completed via hot-unplug/hot-plug replacement (no direct reset event)',
      attempts: device.resetAttempts,
      failures: device.resetFailures,
    });
  } else if (failedReset) {
    push({
      key: 'reset_device',
      phase: 'reset',
      action: 'reset',
      title: 'Reset device and wait for readiness',
      status: 'failed',
      detail: `last reset via ${failedReset.method} ended ${failedReset.outcome}${failedReset.error ? `: ${failedReset.error}` : ''}`,
      attempts: device.resetAttempts,
      failures: device.resetFailures,
    });
    const next = ESCALATION_NEXT[failedReset.method] ?? ESCALATION_NEXT.flr;
    if (next.stepKey === 'declare_permanent_failure') {
      push({
        key: next.stepKey,
        phase: 'escalate',
        action: 'declare_failure',
        title: next.title,
        status: 'failed',
        detail: 'FLR, bus reset, hotplug replug and driver reload have all been attempted or are unavailable in the trace.',
        suggestedEvent: null,
      });
    } else {
      push({
        key: next.stepKey,
        phase: 'escalate',
        action: next.action,
        title: next.title,
        status: 'missing',
        detail: `Automatic escalation after ${failedReset.method} ${failedReset.outcome}.`,
        suggestedEvent: buildSuggestedEvent(next, device),
      });
    }
  } else {
    push({
      key: 'reset_device',
      phase: 'reset',
      action: 'reset',
      title: 'Reset device and wait for readiness',
      status: 'missing',
      detail: 'AER recovery requires a reset or hotplug replacement but no successful reset was observed.',
    });
  }

  push({
    key: 'restore_bars',
    phase: 'restore',
    action: 'device_enable',
    title: 'Restore config and enable BAR decoding',
    status: checks.barsEnabled ? 'done' : 'missing',
    detail: checks.barsEnabled ? 'all BAR windows are active' : 'one or more BAR windows are disabled/revoked',
  });

  push({
    key: 'refresh_bar_caches',
    phase: 'restore',
    action: 'bar_cache_refresh',
    title: 'Invalidate and re-read BAR pointers in upper queues',
    status: checks.barCachesFresh ? 'done' : 'missing',
    detail: checks.barCachesFresh
      ? 'all queue BAR caches match the current BAR generation'
      : `${evaluation.staleQueues.length} queue(s) still cache an older BAR generation: ${evaluation.staleQueues.join(', ')}`,
  });

  push({
    key: 'teardown_dma_mappings',
    phase: 'dma',
    action: 'dma_unmap',
    title: 'Tear down stale DMA mappings from the old epoch',
    status: checks.mappingsClean ? 'done' : 'missing',
    detail: checks.mappingsClean
      ? 'no active residual mappings remain'
      : `${evaluation.unresolvedResiduals.length} residual mapping(s) still reference the old epoch/removed device`,
  });

  if (checks.mappingsRemapped === null) {
    push({ key: 'remap_dma', phase: 'dma', action: 'dma_map', title: 'Create DMA mappings for the new epoch', status: 'not_required', detail: 'device epoch did not change' });
  } else {
    push({
      key: 'remap_dma',
      phase: 'dma',
      action: 'dma_map',
      title: 'Create DMA mappings for the new epoch',
      status: checks.mappingsRemapped ? 'done' : 'missing',
      detail: checks.mappingsRemapped ? 'current-epoch active DMA mapping(s) exist' : 'no active DMA mapping for the current epoch',
    });
  }

  push({
    key: 'rebind_driver',
    phase: 'driver',
    action: 'driver_probe',
    title: 'Bind/resume driver after reset or reload',
    status: checks.driverBound && checks.driverResumed ? 'done' : 'missing',
    detail: !checks.driverBound
      ? 'driver is unbound'
      : checks.driverResumed ? 'driver bound and resumed' : 'driver remove was not followed by probe/reload/resume',
  });

  if (checks.queuesRestarted === null) {
    push({ key: 'restart_queues', phase: 'queue', action: 'queue_start', title: 'Restart upper-layer queues', status: 'not_required', detail: 'no queues attached to device' });
  } else {
    push({
      key: 'restart_queues',
      phase: 'queue',
      action: 'queue_start',
      title: 'Restart upper-layer queues in a stop/start cycle',
      status: checks.queuesRestarted ? 'done' : 'missing',
      detail: checks.queuesRestarted ? 'all queues are running after a start event' : 'queues were not cycled stop -> start',
    });
  }

  if (checks.lateRequestsDrained === null) {
    push({ key: 'drain_late_requests', phase: 'verify', action: 'queue_drain', title: 'Drain/quarantine late old requests', status: 'not_required', detail: 'no late requests crossed a recovery boundary' });
  } else {
    push({
      key: 'drain_late_requests',
      phase: 'verify',
      action: 'queue_drain',
      title: 'Drain/quarantine late requests that referenced old memory/BARs',
      status: checks.lateRequestsDrained ? 'done' : 'missing',
      detail: checks.lateRequestsDrained ? 'drain recorded after the last late access' : 'late stale requests remain unhandled',
    });
  }

  return steps;
}

function describeResetHistory(entries) {
  if (entries.length === 0) return 'no reset events';
  return entries.map((entry) => `#${entry.attempt} ${entry.method}:${entry.outcome}`).join('; ');
}

function buildSuggestedEvent(next, device) {
  if (next.action === 'reset') {
    return { type: 'reset', deviceId: device.id, method: next.method, outcome: 'succeeded' };
  }
  if (next.action === 'hotplug') {
    return { type: 'hotplug', deviceId: device.id, action: 'unplug' };
  }
  if (next.action === 'driver_event') {
    return { type: 'driver_event', deviceId: device.id, action: 'reload' };
  }
  return null;
}

export function buildRecoveryPlan(ctx) {
  const triggerIds = new Set();
  for (const event of ctx.aerEvents) {
    if (event.severity !== 'correctable') triggerIds.add(event.deviceId);
  }
  for (const action of ctx.actions) {
    if ((action.kind === 'reset' || action.kind === 'hotplug') && action.deviceId) {
      triggerIds.add(action.deviceId);
    }
    if (action.kind === 'root_port' && ['bus_reset', 'link_down'].includes(action.action) && action.deviceId) {
      triggerIds.add(action.deviceId);
    }
  }
  // A bus reset / hotplug rotation may advance the epoch of devices that were
  // not the explicit event target (e.g. sibling endpoints on the same bus).
  for (const device of ctx.devices.values()) {
    if (device.epochBumpSeqs.length > 0) triggerIds.add(device.id);
  }

  if (triggerIds.size === 0) {
    return { order: [], requiredActions: [], triggerIds: [] };
  }

  const expanded = new Set(triggerIds);
  for (const id of triggerIds) {
    for (const ancestor of ancestorChain(id, ctx.topology)) expanded.add(ancestor);
  }
  const orderedIds = topoOrder([...expanded], ctx.topology);

  const order = orderedIds.map((id, index) => {
    const device = ctx.devices.get(id);
    const evaluation = evaluateDevice(ctx, device);
    const isTrigger = triggerIds.has(id);
    const steps = buildDeviceSteps(ctx, device, evaluation, isTrigger);
    return {
      order: index + 1,
      deviceId: id,
      bdf: device.bdf,
      type: device.type,
      name: device.name,
      role: isTrigger ? 'recovery-target' : 'root-port-infrastructure',
      parentId: device.parentId,
      availability: evaluation.availability,
      state: evaluation.state,
      reasons: evaluation.reasons,
      aerCounts: { ...device.aerCounts },
      resetAttempts: device.resetAttempts,
      resetFailures: device.resetFailures,
      steps,
    };
  });

  const requiredActions = [];
  for (const planDevice of order) {
    for (const step of planDevice.steps) {
      if (step.status !== 'missing' && step.status !== 'failed') continue;
      requiredActions.push({
        id: `req-${String(requiredActions.length + 1).padStart(3, '0')}`,
        deviceOrder: planDevice.order,
        deviceId: planDevice.deviceId,
        stepKey: step.key,
        phase: step.phase,
        action: step.action,
        title: step.title,
        status: step.status,
        detail: step.detail ?? null,
        suggestedEvent: step.suggestedEvent ?? null,
      });
    }
  }

  return { order, requiredActions, triggerIds: [...triggerIds] };
}

export const AVAILABILITY_LABELS = Object.freeze({
  available: '可用 (available)',
  degraded: '降级 (degraded)',
  recovering: '恢复中 (recovering)',
  unavailable: '不可用 (unavailable)',
  removed: '已热拔 (removed)',
});

function canonicalState(device, availability) {
  switch (availability) {
    case 'removed':
      return 'removed';
    case 'degraded':
      return 'aer-correctable';
    case 'available': {
      const hadRecovery = (device.highestSeverity && device.highestSeverity !== 'correctable')
        || device.plugSeq !== null
        || device.driverGeneration > 0;
      return hadRecovery ? 'recovered' : 'healthy';
    }
    case 'unavailable':
    case 'recovering':
    default:
      return device.state;
  }
}

export function evaluateDevice(ctx, device) {
  const result = evaluateDeviceRaw(ctx, device);
  result.state = canonicalState(device, result.availability);
  return result;
}
