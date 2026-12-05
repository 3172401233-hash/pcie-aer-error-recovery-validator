// Shared fixtures and assertions for the AER recovery validator tests.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateScenario } from '../src/index.js';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function scenarioPath(fileName) {
  return path.join(projectRoot, 'scenarios', fileName);
}

export function loadScenario(fileName) {
  return JSON.parse(readFileSync(scenarioPath(fileName), 'utf8'));
}

export function runFile(fileName) {
  return validateScenario(loadScenario(fileName));
}

export function defaultDevices() {
  return [
    {
      id: 'rp0',
      bdf: '0000:00:1c.0',
      type: 'root-port',
      name: 'CPU Root Port 0',
      parentId: null,
      driver: 'pcieport',
      bars: [],
    },
    {
      id: 'ep0',
      bdf: '0000:01:00.0',
      type: 'endpoint',
      name: 'Acme DMA Accelerator',
      parentId: 'rp0',
      driver: 'acme_dma',
      bars: [{ index: 0, size: 1048576, base: '0xf0000000' }],
    },
  ];
}

export function defaultQueues() {
  return [{ id: 'q0', deviceId: 'ep0', name: 'queue-0', cachedBar: { index: 0 } }];
}

export function defaultMappings() {
  return [{
    id: 'm0',
    deviceId: 'ep0',
    dmaAddress: '0x10000000',
    size: 4096,
    direction: 'bidirectional',
    backingId: 'mem0',
  }];
}

// Build an inline scenario. Events are replayed in array order; sequence
// numbers are assigned by the engine.
export function makeScenario(events, options = {}) {
  return {
    name: options.name ?? 'inline-scenario',
    description: options.description ?? 'test fixture',
    policy: { resetRetryLimit: 2, ...(options.policy ?? {}) },
    devices: options.devices ?? defaultDevices(),
    queues: options.queues ?? defaultQueues(),
    mappings: options.mappings ?? defaultMappings(),
    backingMemory: options.backingMemory ?? [{ id: 'mem0', recycled: false }],
    events,
  };
}

export function runInline(events, options = {}) {
  return validateScenario(makeScenario(events, options));
}

export function device(report, deviceId) {
  const found = report.devices.find((item) => item.id === deviceId);
  if (!found) throw new Error(`device ${deviceId} not found in report`);
  return found;
}

export function planDevice(report, deviceId) {
  const found = report.reinitializationOrder.find((item) => item.deviceId === deviceId);
  if (!found) throw new Error(`device ${deviceId} not in reinitializationOrder`);
  return found;
}

export function planStep(plan, key) {
  const found = plan.steps.find((step) => step.key === key);
  if (!found) throw new Error(`step ${key} not found on ${plan.deviceId}`);
  return found;
}

export function countKinds(items, key = 'kind') {
  const counts = {};
  for (const item of items) {
    counts[item[key]] = (counts[item[key]] ?? 0) + 1;
  }
  return counts;
}
