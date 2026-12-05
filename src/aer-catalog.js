// AER error catalog and normalization helpers.
//
// This is a policy-level simulation catalog. It mirrors the PCIe AER
// Correctable / Uncorrectable (Non-Fatal / Fatal) error names used by the
// Linux AER driver, but it does not read any hardware registers and never
// touches a real PCIe device.

export const SEVERITY = Object.freeze({
  CORRECTABLE: 'correctable',
  NON_FATAL: 'non_fatal',
  FATAL: 'fatal',
});

export const SEVERITY_RANK = Object.freeze({
  correctable: 0,
  non_fatal: 1,
  fatal: 2,
});

const SEVERITY_ALIASES = Object.freeze({
  correctable: 'correctable',
  correct: 'correctable',
  cor: 'correctable',
  nonfatal: 'non_fatal',
  non_fatal: 'non_fatal',
  'non-fatal': 'non_fatal',
  nonf: 'non_fatal',
  fatal: 'fatal',
  fat: 'fatal',
});

export function normalizeSeverity(value) {
  if (value === undefined || value === null) return null;
  const key = String(value).toLowerCase().trim();
  const normalized = SEVERITY_ALIASES[key];
  if (!normalized) {
    throw new Error(`Unknown AER severity: ${JSON.stringify(value)}. Expected correctable, non_fatal or fatal.`);
  }
  return normalized;
}

// Code -> metadata. `defaultSeverity` is only a hint taken from the PCIe
// spec severity conventions; the scenario severity is authoritative because
// the Uncorrectable Error Severity register is implementation configurable.
export const AER_CATALOG = Object.freeze({
  receiver_error: {
    code: 'receiver_error',
    name: 'Receiver Error',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  bad_dllp: {
    code: 'bad_dllp',
    name: 'Bad Data Link Layer Packet',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  replay_num_rollover: {
    code: 'replay_num_rollover',
    name: 'Replay Number Rollover',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  replay_timer_timeout: {
    code: 'replay_timer_timeout',
    name: 'Replay Timer Timeout',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  advisory_non_fatal: {
    code: 'advisory_non_fatal',
    name: 'Advisory Non-Fatal Error',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  corrected_internal_error: {
    code: 'corrected_internal_error',
    name: 'Corrected Internal Error',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  header_log_overflow: {
    code: 'header_log_overflow',
    name: 'Header Log Overflow',
    register: 'correctable',
    defaultSeverity: 'correctable',
  },
  completion_timeout: {
    code: 'completion_timeout',
    name: 'Completion Timeout',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  completer_abort: {
    code: 'completer_abort',
    name: 'Completer Abort',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  unexpected_completion: {
    code: 'unexpected_completion',
    name: 'Unexpected Completion',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  receiver_overflow: {
    code: 'receiver_overflow',
    name: 'Receiver Overflow',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  malformed_tlp: {
    code: 'malformed_tlp',
    name: 'Malformed TLP',
    register: 'uncorrectable',
    defaultSeverity: 'fatal',
  },
  bad_tlp: {
    code: 'bad_tlp',
    name: 'Bad TLP (Malformed TLP)',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  ecrc_error: {
    code: 'ecrc_error',
    name: 'ECRC Error',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  unsupported_request: {
    code: 'unsupported_request',
    name: 'Unsupported Request',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  acsv_violation: {
    code: 'acsv_violation',
    name: 'ACSV Violation',
    register: 'uncorrectable',
    defaultSeverity: 'fatal',
  },
  uncorrectable_internal_error: {
    code: 'uncorrectable_internal_error',
    name: 'Uncorrectable Internal Error',
    register: 'uncorrectable',
    defaultSeverity: 'fatal',
  },
  mc_blocked_tlp: {
    code: 'mc_blocked_tlp',
    name: 'MC Blocked TLP',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  atomicop_egress_blocked: {
    code: 'atomicop_egress_blocked',
    name: 'AtomicOp Egress Blocked',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  tlp_prefix_blocked: {
    code: 'tlp_prefix_blocked',
    name: 'TLP Prefix Blocked',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  poisoned_tlp: {
    code: 'poisoned_tlp',
    name: 'Poisoned TLP',
    register: 'uncorrectable',
    defaultSeverity: 'non_fatal',
  },
  data_link_protocol_error: {
    code: 'data_link_protocol_error',
    name: 'Data Link Protocol Error',
    register: 'uncorrectable',
    defaultSeverity: 'fatal',
  },
  surprise_down: {
    code: 'surprise_down',
    name: 'Surprise Down Error',
    register: 'uncorrectable',
    defaultSeverity: 'fatal',
  },
});

export function describeAerCode(code) {
  return AER_CATALOG[String(code ?? '').toLowerCase()] ?? null;
}

export const RESET_METHODS = Object.freeze({
  flr: { id: 'flr', name: 'Function Level Reset', escalationOrder: 0 },
  warm_reset: { id: 'warm_reset', name: 'Warm Reset', escalationOrder: 1 },
  cold_reset: { id: 'cold_reset', name: 'Cold Reset', escalationOrder: 2 },
  secondary_bus_reset: {
    id: 'secondary_bus_reset',
    name: 'Secondary Bus Reset (issued by root port/bridge)',
    escalationOrder: 3,
  },
  hotplug_replug: { id: 'hotplug_replug', name: 'Hot-unplug + hot-plug', escalationOrder: 4 },
  driver_reload: { id: 'driver_reload', name: 'Driver unbind + rebind (reload)', escalationOrder: 5 },
});

export function normalizeResetMethod(value) {
  const key = String(value ?? 'flr').toLowerCase().replace(/-/g, '_');
  const aliases = {
    flr: 'flr',
    function_level_reset: 'flr',
    functionreset: 'flr',
    warm: 'warm_reset',
    warmreset: 'warm_reset',
    warm_reset: 'warm_reset',
    cold: 'cold_reset',
    coldreset: 'cold_reset',
    cold_reset: 'cold_reset',
    sbr: 'secondary_bus_reset',
    secondary_bus_reset: 'secondary_bus_reset',
    bus_reset: 'secondary_bus_reset',
    hotplug: 'hotplug_replug',
    replug: 'hotplug_replug',
    hotplug_replug: 'hotplug_replug',
    reload: 'driver_reload',
    driver_reload: 'driver_reload',
  };
  return aliases[key] ?? key;
}

export function normalizeOutcome(value) {
  const key = String(value ?? 'succeeded').toLowerCase();
  if (['success', 'succeeded', 'ok', 'done', 'completed'].includes(key)) return 'succeeded';
  if (['failed', 'failure', 'error', 'fail'].includes(key)) return 'failed';
  if (['timeout', 'timed_out', 'timedout'].includes(key)) return 'timeout';
  return key;
}
