// Deterministic scenario replay / audit engine for PCIe AER recovery.
//
// The engine never opens /sys/bus/pci, never issues ioctls and never talks to
// hardware. It replays a JSON event trace and tracks the simulated lifecycle
// of devices, BAR windows, DMA mappings and upper-layer queues.

import {
  AER_CATALOG,
  SEVERITY_RANK,
  normalizeSeverity,
  normalizeOutcome,
  normalizeResetMethod,
  describeAerCode,
} from './aer-catalog.js';
import { buildTopology, rootPortOf, descendantIds } from './topology.js';

const DMA_BASE = 0x10000000;

export function normalizeScenario(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Scenario must be a JSON object');
  }
  if (!Array.isArray(input.devices) || input.devices.length === 0) {
    throw new Error('Scenario requires a non-empty `devices` array');
  }
  if (!Array.isArray(input.events)) {
    throw new Error('Scenario requires an `events` array');
  }
  return {
    name: input.name ?? 'unnamed-scenario',
    description: input.description ?? '',
    policy: {
      resetRetryLimit: input.policy?.resetRetryLimit ?? 2,
      strictOrdering: input.policy?.strictOrdering ?? false,
    },
    devices: input.devices,
    queues: input.queues ?? [],
    mappings: input.mappings ?? [],
    backingMemory: input.backingMemory ?? [],
    events: input.events,
  };
}

export function createContext(scenario) {
  const topology = buildTopology(scenario.devices);
  const ctx = {
    scenario,
    topology,
    seq: 0,
    devices: new Map(),
    queues: new Map(),
    mappings: new Map(),
    backing: new Map(),
    pendingRequests: new Map(),
    accesses: [],
    findings: [],
    residuals: [],
    actions: [],
    aerEvents: [],
    warnings: [],
    dmaAllocCursor: DMA_BASE,
  };

  for (const definition of scenario.devices) {
    const bars = new Map();
    for (const bar of definition.bars ?? []) {
      const index = Number(bar.index ?? 0);
      bars.set(index, {
        index,
        base: bar.base ?? `0xf0000000${index ? `_${index}` : ''}`,
        size: bar.size ?? 1024 * 1024,
        generation: 0,
        active: bar.active ?? true,
      });
    }
    ctx.devices.set(definition.id, {
      id: definition.id,
      bdf: definition.bdf ?? '0000:00:00.0',
      type: definition.type ?? 'endpoint',
      name: definition.name ?? definition.id,
      parentId: definition.parentId ?? null,
      driverName: definition.driver ?? null,
      present: true,
      linkUp: true,
      driverBound: definition.driver ? true : false,
      driverGeneration: 0,
      epoch: 0,
      instance: 0,
      state: 'healthy',
      highestSeverity: null,
      aerCounts: { correctable: 0, non_fatal: 0, fatal: 0 },
      lastAer: null,
      resetAttempts: 0,
      resetSuccesses: 0,
      resetFailures: 0,
      lastReset: null,
      epochBumpSeqs: [],
      unplugSeq: null,
      plugSeq: null,
      probeSeq: null,
      removeSeq: null,
      resumeSeq: null,
      bars,
    });
  }

  for (const backing of scenario.backingMemory) {
    ctx.backing.set(backing.id, { id: backing.id, recycled: backing.recycled ?? false });
  }

  for (const queueDefinition of scenario.queues) {
    const device = ctx.devices.get(queueDefinition.deviceId);
    if (!device) {
      throw new Error(`Queue ${queueDefinition.id} references unknown device ${queueDefinition.deviceId}`);
    }
    const barCache = new Map();
    const cachedBars = queueDefinition.cachedBars
      ?? (queueDefinition.cachedBar ? [queueDefinition.cachedBar] : []);
    for (const cached of cachedBars) {
      const index = Number(cached.index ?? cached.bar ?? 0);
      const bar = device.bars.get(index);
      barCache.set(index, {
        index,
        base: cached.base ?? bar?.base ?? null,
        generation: cached.generation ?? 0,
      });
    }
    ctx.queues.set(queueDefinition.id, {
      id: queueDefinition.id,
      deviceId: queueDefinition.deviceId,
      name: queueDefinition.name ?? queueDefinition.id,
      running: queueDefinition.running ?? true,
      stopSeq: null,
      startSeq: null,
      drainSeq: null,
      barCache,
    });
  }

  for (const mappingDefinition of scenario.mappings) {
    const device = ctx.devices.get(mappingDefinition.deviceId);
    if (!device) {
      throw new Error(`Mapping ${mappingDefinition.id} references unknown device ${mappingDefinition.deviceId}`);
    }
    if (mappingDefinition.backingId && !ctx.backing.has(mappingDefinition.backingId)) {
      ctx.backing.set(mappingDefinition.backingId, { id: mappingDefinition.backingId, recycled: false });
    }
    ctx.mappings.set(mappingDefinition.id, {
      id: mappingDefinition.id,
      deviceId: mappingDefinition.deviceId,
      dmaAddress: mappingDefinition.dmaAddress ?? allocateDmaAddress(ctx),
      size: mappingDefinition.size ?? 4096,
      direction: mappingDefinition.direction ?? 'bidirectional',
      backingId: mappingDefinition.backingId ?? null,
      generation: mappingDefinition.generation ?? 0,
      state: 'active',
      createdAtSeq: 0,
      unmappedAtSeq: null,
      version: 1,
    });
  }

  return ctx;
}

function allocateDmaAddress(ctx) {
  const address = ctx.dmaAllocCursor;
  ctx.dmaAllocCursor += 0x1000;
  return `0x${address.toString(16)}`;
}

function nextSeq(ctx) {
  ctx.seq += 1;
  return ctx.seq;
}

function addAction(ctx, entry) {
  const action = { seq: ctx.seq, ...entry };
  ctx.actions.push(action);
  return action;
}

export function addFinding(ctx, finding) {
  const record = { id: `acc-${String(ctx.findings.length + 1).padStart(3, '0')}`, seq: ctx.seq, ...finding };
  ctx.findings.push(record);
  ctx.accesses.push({
    accessId: record.id,
    seq: record.seq,
    deviceId: record.deviceId ?? null,
    queueId: record.queueId ?? null,
    requestId: record.requestId ?? null,
    verdict: 'error',
    kind: record.kind,
  });
  return record;
}

function addOkAccess(ctx, access) {
  ctx.accesses.push({
    accessId: `ok-${String(ctx.accesses.length + 1).padStart(3, '0')}`,
    seq: ctx.seq,
    verdict: 'ok',
    ...access,
  });
}

function warn(ctx, message, extra = {}) {
  ctx.warnings.push({ seq: ctx.seq, message, ...extra });
}

function getDevice(ctx, deviceId, eventLabel) {
  const device = ctx.devices.get(deviceId);
  if (!device) {
    throw new Error(`${eventLabel} references unknown device id: ${String(deviceId)}`);
  }
  return device;
}

// Record a residual mapping condition. The same mapping may be detected again
// after a later epoch bump; each detection is tracked separately so the
// report can show whether cleanup happened.
function recordResidual(ctx, mapping, kind, detail) {
  const existing = ctx.residuals.find(
    (item) => item.mappingId === mapping.id && item.kind === kind && item.resolved === false,
  );
  if (existing) return existing;
  const record = {
    id: `res-${String(ctx.residuals.length + 1).padStart(3, '0')}`,
    mappingId: mapping.id,
    deviceId: mapping.deviceId,
    dmaAddress: mapping.dmaAddress,
    backingId: mapping.backingId,
    kind,
    detectedSeq: ctx.seq,
    mappingGeneration: mapping.generation,
    deviceEpoch: ctx.devices.get(mapping.deviceId)?.epoch ?? null,
    detail,
    resolved: false,
    resolvedSeq: null,
  };
  ctx.residuals.push(record);
  return record;
}

function resolveResidualsForMapping(ctx, mappingId, resolvedSeq) {
  for (const residual of ctx.residuals) {
    if (residual.mappingId === mappingId && !residual.resolved) {
      residual.resolved = true;
      residual.resolvedSeq = resolvedSeq;
    }
  }
}

function bumpEpoch(ctx, deviceId, reason) {
  const device = ctx.devices.get(deviceId);
  if (!device) return;
  device.epoch += 1;
  device.epochBumpSeqs.push(ctx.seq);
  for (const bar of device.bars.values()) {
    bar.generation = device.epoch;
  }
  for (const mapping of ctx.mappings.values()) {
    if (mapping.deviceId !== deviceId || mapping.state !== 'active') continue;
    if (mapping.generation < device.epoch) {
      recordResidual(
        ctx,
        mapping,
        'stale_generation_after_reset',
        `Mapping ${mapping.id} (DMA ${mapping.dmaAddress}) still references epoch ${mapping.generation} after ${reason}; device epoch is ${device.epoch}.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

function handleAerError(ctx, event) {
  const severity = normalizeSeverity(event.severity ?? event.level ?? event.aerSeverity);
  if (!severity) throw new Error('aer_error event requires `severity`');
  const code = String(event.code ?? event.error ?? 'unknown').toLowerCase();
  const catalogEntry = describeAerCode(code);
  if (!catalogEntry) {
    warn(ctx, `Unknown AER code '${code}' for device ${event.deviceId}; processed with supplied severity ${severity}.`);
  }
  const device = getDevice(ctx, event.deviceId, 'aer_error');
  const rootPortId = event.rootPortId
    ?? event.source
    ?? rootPortOf(device.id, ctx.topology);

  device.aerCounts[severity] += 1;
  device.lastAer = { seq: ctx.seq, t: event.t ?? null, severity, code, name: catalogEntry?.name ?? code };
  if (!device.highestSeverity || SEVERITY_RANK[severity] > SEVERITY_RANK[device.highestSeverity]) {
    device.highestSeverity = severity;
  }
  if (severity === 'correctable' && device.state === 'healthy') {
    device.state = 'aer-correctable';
  } else if (severity === 'non_fatal') {
    device.state = 'aer-nonfatal';
  } else if (severity === 'fatal') {
    device.state = 'aer-fatal';
  }

  const record = {
    seq: ctx.seq,
    t: event.t ?? null,
    deviceId: device.id,
    bdf: device.bdf,
    rootPortId,
    severity,
    code,
    name: catalogEntry?.name ?? code,
    register: catalogEntry?.register ?? 'unknown',
    detail: event.detail ?? null,
  };
  ctx.aerEvents.push(record);
  addAction(ctx, {
    kind: 'aer_error',
    phase: 'detect',
    deviceId: device.id,
    action: `aer:${severity}:${code}`,
    outcome: 'reported',
    severity,
    code,
    rootPortId,
    detail: event.detail ?? null,
  });
}

function handleRootPort(ctx, event) {
  const device = getDevice(ctx, event.deviceId, 'root_port');
  const action = String(event.action ?? 'aer_forward').toLowerCase();
  addAction(ctx, {
    kind: 'root_port',
    phase: 'detect',
    deviceId: device.id,
    action,
    outcome: event.outcome ?? 'info',
    detail: event.detail ?? null,
  });
  if (action === 'link_down') {
    device.linkUp = false;
    if (device.state === 'healthy' || device.state === 'aer-correctable') device.state = 'link-down';
  } else if (action === 'link_up') {
    device.linkUp = true;
    if (device.state === 'link-down') device.state = 'healthy';
  } else if (action === 'bus_reset') {
    const outcome = normalizeOutcome(event.outcome);
    if (outcome === 'succeeded') {
      for (const id of descendantIds(device.id, ctx.topology)) {
        bumpEpoch(ctx, id, `root port ${device.id} secondary bus reset`);
      }
    }
  }
}

function handleReset(ctx, event) {
  const device = getDevice(ctx, event.deviceId, 'reset');
  const method = normalizeResetMethod(event.method ?? 'flr');
  const outcome = normalizeOutcome(event.outcome ?? event.result);
  const attempt = Number(event.attempt ?? device.resetAttempts + 1);

  device.resetAttempts += 1;
  const action = addAction(ctx, {
    kind: 'reset',
    phase: 'reset',
    deviceId: device.id,
    action: 'reset',
    method,
    methodName: RESET_METHOD_NAMES[method] ?? method,
    outcome,
    attempt,
    issuedBy: event.issuedBy ?? (method === 'secondary_bus_reset' ? device.parentId ?? null : null),
    error: event.error ?? event.detail ?? null,
  });
  device.lastReset = action;

  if (outcome === 'succeeded') {
    device.resetSuccesses += 1;
    device.state = 'recovering';
    if (method === 'secondary_bus_reset') {
      // A secondary bus reset is issued by the upstream bridge/root port and
      // resets every device on that secondary bus (siblings included).
      const busOwnerId = device.parentId ?? device.id;
      const affected = new Set([device.id, ...descendantIds(busOwnerId, ctx.topology)]);
      for (const id of affected) {
        bumpEpoch(ctx, id, `successful ${method} reset`);
      }
    } else if (method === 'hotplug_replug') {
      applyHotplugEffect(ctx, device.id, 'unplug', { seq: ctx.seq });
      applyHotplugEffect(ctx, device.id, 'plug', { seq: ctx.seq, bars: event.bars, bdf: event.bdf });
    } else {
      bumpEpoch(ctx, device.id, `successful ${method} reset`);
    }
  } else {
    device.resetFailures += 1;
    device.state = 'reset-failed';
  }
}

const RESET_METHOD_NAMES = {
  flr: 'Function Level Reset',
  warm_reset: 'Warm Reset',
  cold_reset: 'Cold Reset',
  secondary_bus_reset: 'Secondary Bus Reset',
  hotplug_replug: 'Hot-unplug + hot-plug',
  driver_reload: 'Driver reload',
};

function applyHotplugEffect(ctx, deviceId, action, overrides = {}) {
  const device = ctx.devices.get(deviceId);
  if (!device) return;
  if (action === 'unplug') {
    device.present = false;
    device.linkUp = false;
    device.state = 'removed';
    device.unplugSeq = overrides.seq ?? ctx.seq;
    for (const bar of device.bars.values()) bar.active = false;
    for (const mapping of ctx.mappings.values()) {
      if (mapping.deviceId === deviceId && mapping.state === 'active') {
        recordResidual(
          ctx,
          mapping,
          'active_mapping_on_removed_device',
          `Hot-unplug removed ${deviceId}; mapping ${mapping.id} (DMA ${mapping.dmaAddress}) was never unmapped.`,
        );
      }
    }
  } else if (action === 'plug') {
    device.present = true;
    device.linkUp = true;
    device.instance += 1;
    device.epoch += 1;
    device.epochBumpSeqs.push(overrides.seq ?? ctx.seq);
    device.plugSeq = overrides.seq ?? ctx.seq;
    device.state = 'recovering';
    if (overrides.bdf) device.bdf = overrides.bdf;
    if (Array.isArray(overrides.bars)) {
      device.bars.clear();
      for (const barDefinition of overrides.bars) {
        const index = Number(barDefinition.index ?? 0);
        device.bars.set(index, {
          index,
          base: barDefinition.base ?? null,
          size: barDefinition.size ?? 1024 * 1024,
          generation: device.epoch,
          active: barDefinition.active ?? true,
        });
      }
    } else {
      for (const bar of device.bars.values()) {
        bar.generation = device.epoch;
        bar.active = true;
      }
    }
    for (const mapping of ctx.mappings.values()) {
      if (mapping.deviceId !== deviceId || mapping.state !== 'active') continue;
      if (mapping.generation < device.epoch) {
        recordResidual(
          ctx,
          mapping,
          'stale_generation_after_hotplug',
          `Hot-plug created instance ${device.instance} of ${deviceId} (epoch ${device.epoch}); mapping ${mapping.id} still uses epoch ${mapping.generation}.`,
        );
      }
    }
  }
}

function handleHotplug(ctx, event) {
  const device = getDevice(ctx, event.deviceId, 'hotplug');
  const rawAction = String(event.action ?? 'plug').toLowerCase();
  const action = ['unplug', 'remove', 'disconnect', 'eject'].includes(rawAction) ? 'unplug'
    : ['plug', 'add', 'connect', 'insert', 'replug'].includes(rawAction) ? 'plug'
      : rawAction;
  addAction(ctx, {
    kind: 'hotplug',
    phase: 'hotplug',
    deviceId: device.id,
    action,
    outcome: 'completed',
    slot: event.slot ?? null,
    bdf: event.bdf ?? null,
    detail: event.detail ?? null,
  });
  applyHotplugEffect(ctx, device.id, action, {
    seq: ctx.seq,
    bars: event.bars,
    bdf: event.bdf,
  });
}

function handleDriverEvent(ctx, event) {
  const device = getDevice(ctx, event.deviceId, 'driver_event');
  const action = String(event.action ?? '').toLowerCase();
  addAction(ctx, {
    kind: 'driver_event',
    phase: 'driver',
    deviceId: device.id,
    action,
    outcome: event.outcome ?? 'applied',
    queueId: event.queueId ?? null,
    detail: event.detail ?? null,
  });

  const targetQueues = event.queueId
    ? [ctx.queues.get(event.queueId)].filter(Boolean)
    : [...ctx.queues.values()].filter((queue) => queue.deviceId === device.id);

  switch (action) {
    case 'probe':
      device.driverBound = true;
      device.probeSeq = ctx.seq;
      if (device.present) device.state = device.highestSeverity === 'fatal' ? 'recovering' : 'recovered';
      break;
    case 'remove':
    case 'unbind':
      device.driverBound = false;
      device.removeSeq = ctx.seq;
      if (device.present) device.state = 'driver-removed';
      for (const queue of targetQueues) {
        queue.running = false;
        queue.stopSeq = ctx.seq;
      }
      break;
    case 'reload':
      device.driverBound = true;
      device.driverGeneration += 1;
      device.probeSeq = ctx.seq;
      if (device.present) device.state = 'recovered';
      break;
    case 'resume':
      device.driverBound = true;
      device.resumeSeq = ctx.seq;
      if (device.present && device.state !== 'removed') device.state = 'recovered';
      break;
    case 'suspend':
      device.state = 'suspended';
      break;
    case 'reset_prepare':
      device.state = 'resetting';
      break;
    case 'device_enable':
      for (const bar of device.bars.values()) bar.active = true;
      break;
    case 'device_disable':
      for (const bar of device.bars.values()) bar.active = false;
      break;
    case 'queue_stop':
      for (const queue of targetQueues) {
        queue.running = false;
        queue.stopSeq = ctx.seq;
      }
      break;
    case 'queue_start':
      for (const queue of targetQueues) {
        queue.running = true;
        queue.startSeq = ctx.seq;
      }
      break;
    case 'queue_drain':
      for (const queue of targetQueues) queue.drainSeq = ctx.seq;
      break;
    case 'bar_cache_refresh':
    case 'refresh_bar': {
      const barIndex = event.bar === undefined ? null : Number(event.bar ?? 0);
      for (const queue of targetQueues) {
        for (const [index, cache] of queue.barCache.entries()) {
          if (barIndex !== null && index !== barIndex) continue;
          const bar = device.bars.get(index);
          if (!bar) continue;
          cache.generation = bar.generation;
          cache.base = bar.base;
        }
      }
      break;
    }
    case 'quarantine_request':
      warn(ctx, `Quarantine action recorded for request ${event.requestId ?? '?'} on ${device.id}`);
      break;
    default:
      warn(ctx, `Unknown driver action '${action}' on ${device.id}`);
  }
}

function handleQueueEvent(ctx, event) {
  const queue = ctx.queues.get(event.queueId);
  if (!queue) throw new Error(`queue_event references unknown queue ${event.queueId}`);
  const action = String(event.action ?? '').toLowerCase();
  addAction(ctx, {
    kind: 'queue_event',
    phase: 'driver',
    deviceId: queue.deviceId,
    queueId: queue.id,
    action,
    outcome: 'applied',
    detail: event.detail ?? null,
  });
  if (action === 'stop') {
    queue.running = false;
    queue.stopSeq = ctx.seq;
  } else if (action === 'start') {
    queue.running = true;
    queue.startSeq = ctx.seq;
  } else if (action === 'drain') {
    queue.drainSeq = ctx.seq;
  } else if (action === 'refresh_bar' || action === 'bar_cache_refresh') {
    const device = ctx.devices.get(queue.deviceId);
    const barIndex = event.bar === undefined ? null : Number(event.bar ?? 0);
    for (const [index, cache] of queue.barCache.entries()) {
      if (barIndex !== null && index !== barIndex) continue;
      const bar = device?.bars.get(index);
      if (bar) {
        cache.generation = bar.generation;
        cache.base = bar.base;
      }
    }
  } else {
    warn(ctx, `Unknown queue action '${action}' on ${queue.id}`);
  }
}

function handleDmaMap(ctx, event) {
  const device = getDevice(ctx, event.deviceId, 'dma_map');
  const id = event.mappingId ?? `map-${ctx.seq}`;
  const existing = ctx.mappings.get(id);
  if (event.backingId && !ctx.backing.has(event.backingId)) {
    ctx.backing.set(event.backingId, { id: event.backingId, recycled: false });
  }
  const mapping = {
    id,
    deviceId: device.id,
    dmaAddress: event.dmaAddress ?? allocateDmaAddress(ctx),
    size: event.size ?? 4096,
    direction: event.direction ?? 'bidirectional',
    backingId: event.backingId ?? existing?.backingId ?? null,
    generation: device.epoch,
    state: 'active',
    createdAtSeq: ctx.seq,
    unmappedAtSeq: null,
    version: existing ? existing.version + 1 : 1,
  };
  ctx.mappings.set(id, mapping);
  addAction(ctx, {
    kind: 'dma_map',
    phase: 'dma',
    deviceId: device.id,
    action: 'dma_map',
    outcome: 'succeeded',
    mappingId: id,
    dmaAddress: mapping.dmaAddress,
    generation: mapping.generation,
  });
}

function handleDmaUnmap(ctx, event) {
  const mapping = ctx.mappings.get(event.mappingId);
  if (!mapping) {
    warn(ctx, `dma_unmap references unknown mapping ${event.mappingId}`);
    return;
  }
  mapping.state = 'unmapped';
  mapping.unmappedAtSeq = ctx.seq;
  resolveResidualsForMapping(ctx, mapping.id, ctx.seq);
  addAction(ctx, {
    kind: 'dma_unmap',
    phase: 'dma',
    deviceId: mapping.deviceId,
    action: 'dma_unmap',
    outcome: 'succeeded',
    mappingId: mapping.id,
    dmaAddress: mapping.dmaAddress,
  });
}

function findMappingForAddress(ctx, deviceId, dmaAddress) {
  if (dmaAddress === undefined || dmaAddress === null) return null;
  const wanted = String(dmaAddress).toLowerCase();
  for (const mapping of ctx.mappings.values()) {
    if (mapping.deviceId === deviceId && String(mapping.dmaAddress).toLowerCase() === wanted) {
      return mapping;
    }
  }
  return null;
}

function evaluateDmaRequest(ctx, event) {
  const phase = event.phase ?? 'execute';
  const requestId = event.requestId ?? `req-${ctx.seq}`;
  const explicitDevice = event.deviceId
    ? ctx.devices.get(event.deviceId)
    : event.mappingId ? ctx.mappings.get(event.mappingId)?.deviceId
      ? ctx.devices.get(ctx.mappings.get(event.mappingId).deviceId) : null
      : null;

  if (phase === 'enqueue') {
    const snapshot = {
      requestId,
      seq: ctx.seq,
      deviceId: explicitDevice?.id ?? event.deviceId ?? null,
      mappingId: event.mappingId ?? null,
      dmaAddress: event.dmaAddress ?? null,
      queueId: event.queueId ?? null,
      epoch: explicitDevice?.epoch ?? null,
    };
    ctx.pendingRequests.set(requestId, snapshot);
    evaluateDmaAccess(ctx, event, explicitDevice, requestId, phase, { late: false, crossedReset: false });
    return;
  }

  const enqueue = ctx.pendingRequests.get(requestId);
  const crossedReset = Boolean(
    enqueue && explicitDevice && enqueue.epoch !== null && enqueue.epoch !== explicitDevice.epoch,
  );
  const late = Boolean(enqueue && crossedReset);
  evaluateDmaAccess(ctx, event, explicitDevice, requestId, phase, { late, crossedReset, enqueue });
  ctx.pendingRequests.delete(requestId);
}

function evaluateDmaAccess(ctx, event, device, requestId, phase, timing) {
  const deviceId = device?.id ?? event.deviceId ?? null;
  const base = {
    deviceId,
    queueId: event.queueId ?? timing.enqueue?.queueId ?? null,
    requestId,
    phase,
    late: timing.late,
    crossedReset: timing.crossedReset,
    t: event.t ?? null,
  };

  if (!device) {
    addFinding(ctx, {
      ...base,
      kind: 'dma_unknown_device',
      severity: 'critical',
      detail: `DMA request ${requestId} targets unknown device ${String(event.deviceId)}`,
    });
    return;
  }

  if (!device.present) {
    addFinding(ctx, {
      ...base,
      kind: 'dma_to_removed_device',
      severity: 'critical',
      mappingId: event.mappingId ?? null,
      dmaAddress: event.dmaAddress ?? null,
      detail: `DMA request ${requestId} reached removed device ${device.id} (BDF ${device.bdf}); the device is hot-unplugged and its DMA context is gone.`,
      evidence: { present: false, instance: device.instance, epoch: device.epoch },
    });
    return;
  }

  let mapping = event.mappingId ? ctx.mappings.get(event.mappingId) : null;
  if (!mapping && event.dmaAddress !== undefined && event.dmaAddress !== null) {
    mapping = findMappingForAddress(ctx, device.id, event.dmaAddress);
  }

  if (!mapping) {
    addFinding(ctx, {
      ...base,
      kind: 'unknown_dma_address',
      severity: 'error',
      dmaAddress: event.dmaAddress ?? null,
      detail: `DMA request ${requestId} on ${device.id} uses DMA address ${String(event.dmaAddress ?? event.mappingId)} with no tracked mapping.`,
      evidence: { deviceEpoch: device.epoch },
    });
    return;
  }

  const backing = mapping.backingId ? ctx.backing.get(mapping.backingId) : null;
  const evidence = {
    mappingId: mapping.id,
    dmaAddress: mapping.dmaAddress,
    mappingGeneration: mapping.generation,
    deviceEpoch: device.epoch,
    mappingState: mapping.state,
    backingId: mapping.backingId,
    backingRecycled: backing?.recycled ?? false,
  };

  if (mapping.state === 'unmapped') {
    addFinding(ctx, {
      ...base,
      kind: 'stale_dma_use_after_unmap',
      severity: 'critical',
      mappingId: mapping.id,
      dmaAddress: mapping.dmaAddress,
      detail: `Late DMA request ${requestId} still references unmapped mapping ${mapping.id} (DMA ${mapping.dmaAddress}); the old backing memory${backing?.recycled ? ` ${mapping.backingId} has been recycled` : ' may be reused'}.`,
      evidence,
    });
    return;
  }

  if (mapping.generation < device.epoch) {
    addFinding(ctx, {
      ...base,
      kind: 'stale_dma_generation',
      severity: 'critical',
      mappingId: mapping.id,
      dmaAddress: mapping.dmaAddress,
      detail: `DMA request ${requestId} on ${device.id} points at old memory via mapping ${mapping.id} (epoch ${mapping.generation}); device is at epoch ${device.epoch} after reset/hotplug.`,
      evidence,
    });
    return;
  }

  addOkAccess(ctx, {
    deviceId: device.id,
    queueId: base.queueId,
    requestId,
    phase,
    kind: 'dma_ok',
    mappingId: mapping.id,
  });
}

function evaluateBarAccess(ctx, event) {
  const queue = ctx.queues.get(event.queueId);
  const barIndex = Number(event.bar ?? event.barIndex ?? 0);
  const base = {
    queueId: event.queueId ?? null,
    deviceId: queue?.deviceId ?? event.deviceId ?? null,
    bar: barIndex,
    offset: event.offset ?? null,
    width: event.width ?? null,
    direction: event.direction ?? 'read',
    t: event.t ?? null,
  };

  if (!queue) {
    addFinding(ctx, {
      ...base,
      kind: 'bar_access_unknown_queue',
      severity: 'error',
      detail: `BAR access references unknown queue ${String(event.queueId)}`,
    });
    return;
  }

  const device = ctx.devices.get(queue.deviceId);
  const cache = queue.barCache.get(barIndex);
  const bar = device?.bars.get(barIndex);

  if (!device || !device.present) {
    addFinding(ctx, {
      ...base,
      kind: 'bar_access_removed',
      severity: 'critical',
      detail: `Queue ${queue.id} accessed BAR ${barIndex} (offset ${String(event.offset)}) of hot-unplugged device ${queue.deviceId}; the old BAR window is gone.`,
      evidence: { present: device?.present ?? false, cachedBase: cache?.base ?? null },
    });
    return;
  }

  if (!bar || !bar.active) {
    addFinding(ctx, {
      ...base,
      kind: 'bar_access_revoked',
      severity: 'critical',
      detail: `Queue ${queue.id} accessed disabled/revoked BAR ${barIndex} of ${device.id} at offset ${String(event.offset)}.`,
      evidence: { barActive: bar?.active ?? false, cachedBase: cache?.base ?? null },
    });
    return;
  }

  if (!cache) {
    addFinding(ctx, {
      ...base,
      kind: 'bar_pointer_uninitialized',
      severity: 'error',
      detail: `Queue ${queue.id} has no cached pointer for BAR ${barIndex} of ${device.id}.`,
      evidence: { currentBase: bar.base, currentGeneration: bar.generation },
    });
    return;
  }

  if (cache.generation < bar.generation) {
    addFinding(ctx, {
      ...base,
      kind: 'stale_bar_generation',
      severity: 'critical',
      detail: `Queue ${queue.id} keeps accessing old BAR ${barIndex} of ${device.id}: cached generation ${cache.generation} (base ${String(cache.base)}) vs current generation ${bar.generation} (base ${String(bar.base)}).`,
      evidence: {
        cachedGeneration: cache.generation,
        currentGeneration: bar.generation,
        cachedBase: cache.base,
        currentBase: bar.base,
        queueRunning: queue.running,
      },
    });
    return;
  }

  if (!queue.running) {
    addFinding(ctx, {
      ...base,
      kind: 'access_on_stopped_queue',
      severity: 'warning',
      detail: `Queue ${queue.id} is stopped but still issued a BAR ${barIndex} access at offset ${String(event.offset)}.`,
      evidence: { generation: cache.generation },
    });
    return;
  }

  addOkAccess(ctx, {
    deviceId: device.id,
    queueId: queue.id,
    phase: 'bar',
    kind: 'bar_ok',
    bar: barIndex,
    offset: event.offset ?? null,
  });
}

function handleMemoryRecycle(ctx, event) {
  const id = event.backingId ?? event.memoryId;
  if (!id) {
    warn(ctx, 'memory_recycle event missing backingId');
    return;
  }
  const backing = ctx.backing.get(id) ?? { id, recycled: false };
  backing.recycled = true;
  ctx.backing.set(id, backing);
  addAction(ctx, {
    kind: 'memory_recycle',
    phase: 'memory',
    deviceId: event.deviceId ?? null,
    action: 'memory_recycle',
    outcome: 'applied',
    backingId: id,
  });
}

const HANDLERS = {
  aer_error: handleAerError,
  aer: handleAerError,
  root_port: handleRootPort,
  rootport: handleRootPort,
  reset: handleReset,
  device_reset: handleReset,
  hotplug: handleHotplug,
  hot_plug: handleHotplug,
  driver_event: handleDriverEvent,
  driver: handleDriverEvent,
  queue_event: handleQueueEvent,
  queue: handleQueueEvent,
  dma_map: handleDmaMap,
  dma_unmap: handleDmaUnmap,
  dma_request: evaluateDmaRequest,
  dma: evaluateDmaRequest,
  bar_access: evaluateBarAccess,
  bar: evaluateBarAccess,
  memory_recycle: handleMemoryRecycle,
};

export function processEvent(ctx, event) {
  if (!event || typeof event !== 'object') {
    throw new Error('Each event must be an object');
  }
  const seq = nextSeq(ctx);
  const handler = HANDLERS[event.type];
  if (!handler) {
    warn(ctx, `Unknown event type '${event.type}' at position ${seq}; ignored.`);
    return;
  }
  handler(ctx, event);
}

export function replay(scenarioInput) {
  const scenario = normalizeScenario(scenarioInput);
  const ctx = createContext(scenario);
  for (const event of scenario.events) {
    processEvent(ctx, event);
  }
  return ctx;
}

export { AER_CATALOG };
