// Public API for the PCIe AER recovery validator.

import { replay } from './engine.js';
import { buildRecoveryPlan } from './planner.js';
import { assembleReport, formatText } from './report.js';

export function validateScenario(scenario) {
  const ctx = replay(scenario);
  const plan = buildRecoveryPlan(ctx);
  return assembleReport(ctx, plan);
}

export { replay, createContext, processEvent, normalizeScenario } from './engine.js';
export { buildRecoveryPlan, evaluateDevice } from './planner.js';
export { assembleReport, formatText } from './report.js';
export { AER_CATALOG, SEVERITY, RESET_METHODS, normalizeSeverity } from './aer-catalog.js';
export { buildTopology, topoOrder, rootPortOf, descendantIds, ancestorChain } from './topology.js';
