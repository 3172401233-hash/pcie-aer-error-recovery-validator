// Assembles the final validation report and renders a human-readable summary.

import { evaluateDevice, AVAILABILITY_LABELS } from './planner.js';

export function assembleReport(ctx, plan) {
  const deviceReports = [...ctx.devices.values()].map((device) => {
    const evaluation = evaluateDevice(ctx, device);
    const deviceQueues = [...ctx.queues.values()]
      .filter((queue) => queue.deviceId === device.id)
      .map((queue) => ({
        id: queue.id,
        name: queue.name,
        running: queue.running,
        stale: [...queue.barCache.entries()].some(([index, cache]) => {
          const bar = device.bars.get(Number(index));
          return !bar || cache.generation !== bar.generation;
        }),
        cachedBars: [...queue.barCache.values()].map((cache) => ({ ...cache })),
      }));
    const deviceMappings = [...ctx.mappings.values()]
      .filter((mapping) => mapping.deviceId === device.id)
      .map((mapping) => ({
        id: mapping.id,
        dmaAddress: mapping.dmaAddress,
        size: mapping.size,
        direction: mapping.direction,
        backingId: mapping.backingId,
        generation: mapping.generation,
        state: mapping.state,
        createdAtSeq: mapping.createdAtSeq,
        unmappedAtSeq: mapping.unmappedAtSeq,
      }));

    return {
      id: device.id,
      bdf: device.bdf,
      type: device.type,
      name: device.name,
      parentId: device.parentId,
      driver: device.driverName,
      driverBound: device.driverBound,
      driverGeneration: device.driverGeneration,
      present: device.present,
      linkUp: device.linkUp,
      epoch: device.epoch,
      instance: device.instance,
      state: evaluation.state,
      availability: evaluation.availability,
      availabilityLabel: AVAILABILITY_LABELS[evaluation.availability],
      reasons: evaluation.reasons,
      aerCounts: { ...device.aerCounts },
      resetAttempts: device.resetAttempts,
      resetFailures: device.resetFailures,
      lastReset: device.lastReset ? {
        seq: device.lastReset.seq,
        method: device.lastReset.method,
        outcome: device.lastReset.outcome,
        attempt: device.lastReset.attempt,
        error: device.lastReset.error,
      } : null,
      bars: [...device.bars.values()].map((bar) => ({ ...bar })),
      queues: deviceQueues,
      mappings: deviceMappings,
    };
  });

  const unresolvedResiduals = ctx.residuals.filter((item) => !item.resolved);
  const failedSteps = plan.order.flatMap((devicePlan) =>
    devicePlan.steps.filter((step) => step.status === 'failed').map((step) => ({
      deviceId: devicePlan.deviceId,
      stepKey: step.key,
      title: step.title,
      detail: step.detail,
    })),
  );

  const failReasons = [];
  for (const device of deviceReports) {
    if (device.availability === 'unavailable' || device.availability === 'removed') {
      failReasons.push(`device ${device.id} (${device.bdf}) is ${device.availability}: ${device.reasons.join('; ')}`);
    } else if (device.availability === 'recovering') {
      failReasons.push(`device ${device.id} recovery incomplete: ${device.reasons.join('; ')}`);
    }
  }
  if (unresolvedResiduals.length > 0) {
    failReasons.push(`${unresolvedResiduals.length} unresolved residual DMA mapping(s)`);
  }
  if (failedSteps.length > 0) {
    failReasons.push(`${failedSteps.length} failed recovery step(s)`);
  }

  const warnReasons = [];
  if (ctx.findings.length > 0) {
    const kinds = countBy(ctx.findings, (finding) => finding.kind);
    warnReasons.push(`${ctx.findings.length} erroneous access(es) detected: ${Object.entries(kinds).map(([kind, count]) => `${kind} x${count}`).join(', ')}`);
  }
  if (plan.requiredActions.length > 0 && failReasons.length === 0) {
    warnReasons.push(`${plan.requiredActions.length} recommended recovery action(s) still missing`);
  }

  const verdictStatus = failReasons.length > 0 ? 'fail' : warnReasons.length > 0 ? 'warn' : 'pass';

  const availabilityCounts = { available: 0, degraded: 0, recovering: 0, unavailable: 0, removed: 0 };
  for (const device of deviceReports) availabilityCounts[device.availability] += 1;

  const aerTotals = { correctable: 0, non_fatal: 0, fatal: 0 };
  for (const event of ctx.aerEvents) aerTotals[event.severity] += 1;

  return {
    tool: 'pcie-aer-error-recovery-validator',
    mode: 'simulation-only (no real PCIe device access)',
    nodeVersion: process.version,
    generatedAt: new Date().toISOString(),
    scenario: {
      name: ctx.scenario.name,
      description: ctx.scenario.description,
      policy: ctx.scenario.policy,
    },
    verdict: {
      status: verdictStatus,
      pass: verdictStatus === 'pass',
      failReasons,
      warnings: warnReasons,
    },
    summary: {
      devices: deviceReports.length,
      availability: availabilityCounts,
      aerEvents: aerTotals,
      erroneousAccesses: ctx.findings.length,
      erroneousAccessByKind: countBy(ctx.findings, (finding) => finding.kind),
      residualMappings: ctx.residuals.length,
      unresolvedResidualMappings: unresolvedResiduals.length,
      recoveryActionsObserved: ctx.actions.length,
      requiredRecoveryActions: plan.requiredActions.length,
      reinitializationDevices: plan.order.length,
      warnings: ctx.warnings.length,
    },
    devices: deviceReports,
    reinitializationOrder: plan.order,
    aerEvents: ctx.aerEvents,
    erroneousAccesses: ctx.findings,
    residualMappings: ctx.residuals,
    recoveryActions: ctx.actions.map((action) => ({ id: `act-${String(action.seq).padStart(3, '0')}`, ...action })),
    requiredRecoveryActions: plan.requiredActions,
    queues: deviceReports.flatMap((device) => device.queues.map((queue) => ({ deviceId: device.id, ...queue }))),
    warnings: ctx.warnings,
  };
}

function countBy(items, keyFn) {
  const result = {};
  for (const item of items) {
    const key = keyFn(item);
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
}

export function formatText(report) {
  const lines = [];
  const rule = '='.repeat(72);
  const thin = '-'.repeat(72);
  lines.push(rule);
  lines.push(`PCIe AER 恢复验证报告 — ${report.scenario.name}`);
  lines.push(`模式: ${report.mode} | Node ${report.nodeVersion} | ${report.generatedAt}`);
  lines.push(rule);
  lines.push(`结论: ${report.verdict.status.toUpperCase()}`);
  for (const reason of report.verdict.failReasons) lines.push(`  [FAIL] ${reason}`);
  for (const reason of report.verdict.warnings) lines.push(`  [WARN] ${reason}`);
  if (report.verdict.status === 'pass') lines.push('  [OK] 未发现错误访问、残留映射或未完成的恢复步骤。');

  lines.push('');
  lines.push('设备可用状态:');
  for (const device of report.devices) {
    lines.push(`  - ${device.id} (${device.bdf}, ${device.type}) -> ${device.availability}`);
    lines.push(`      driver=${device.driver ?? '-'} bound=${device.driverBound} epoch=${device.epoch} instance=${device.instance} state=${device.state}`);
    for (const reason of device.reasons) lines.push(`      · ${reason}`);
    if (device.aerCounts.correctable || device.aerCounts.non_fatal || device.aerCounts.fatal) {
      lines.push(`      AER: correctable=${device.aerCounts.correctable} non_fatal=${device.aerCounts.non_fatal} fatal=${device.aerCounts.fatal}`);
    }
    if (device.lastReset) {
      lines.push(`      last reset: ${device.lastReset.method}=${device.lastReset.outcome} (attempt ${device.lastReset.attempt})`);
    }
  }

  lines.push('');
  lines.push('重初始化顺序 (父设备/root port 先行):');
  if (report.reinitializationOrder.length === 0) {
    lines.push('  无需重初始化 (仅 correctable AER 或无恢复触发事件)。');
  }
  for (const planDevice of report.reinitializationOrder) {
    lines.push(`  ${planDevice.order}. ${planDevice.deviceId} (${planDevice.bdf}, ${planDevice.role}) -> ${planDevice.availability}`);
    for (const step of planDevice.steps) {
      const mark = step.status === 'done' ? '[x]' : step.status === 'missing' ? '[ ]' : step.status === 'failed' ? '[!]' : '[-]';
      lines.push(`      ${mark} ${step.phase.padEnd(8)} ${step.title}${step.detail ? ` — ${step.detail}` : ''}`);
    }
  }

  lines.push('');
  lines.push(`错误访问 (${report.erroneousAccesses.length}):`);
  if (report.erroneousAccesses.length === 0) lines.push('  无。');
  for (const access of report.erroneousAccesses) {
    lines.push(`  - ${access.id} [${access.severity}] ${access.kind} device=${access.deviceId ?? '-'} queue=${access.queueId ?? '-'} request=${access.requestId ?? '-'}`);
    lines.push(`      ${access.detail}`);
  }

  lines.push('');
  lines.push(`残留映射 (${report.residualMappings.length}, 未解决 ${report.summary.unresolvedResidualMappings}):`);
  if (report.residualMappings.length === 0) lines.push('  无。');
  for (const residual of report.residualMappings) {
    lines.push(`  - ${residual.id} mapping=${residual.mappingId} device=${residual.deviceId} dma=${residual.dmaAddress} kind=${residual.kind} resolved=${residual.resolved}`);
    lines.push(`      ${residual.detail}`);
  }

  lines.push('');
  lines.push(`恢复动作时间线 (${report.recoveryActions.length} 条观测):`);
  for (const action of report.recoveryActions) {
    lines.push(`  #${String(action.seq).padStart(3, '0')} ${action.kind.padEnd(13)} ${action.deviceId ?? '-'} ${action.action}${action.method ? `(${action.method})` : ''} ${action.outcome ?? ''}`);
  }
  if (report.requiredRecoveryActions.length > 0) {
    lines.push('');
    lines.push(`建议补充的恢复动作 (${report.requiredRecoveryActions.length}):`);
    for (const required of report.requiredRecoveryActions) {
      lines.push(`  - ${required.id} [${required.status}] device=${required.deviceId} ${required.action}: ${required.title}`);
      if (required.detail) lines.push(`      ${required.detail}`);
      if (required.suggestedEvent) lines.push(`      建议事件: ${JSON.stringify(required.suggestedEvent)}`);
    }
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('警告:');
    for (const warning of report.warnings) lines.push(`  - #${warning.seq} ${warning.message}`);
  }

  lines.push(rule);
  lines.push('注意: 本报告由纯软件仿真生成，不访问任何真实 PCIe 设备。');
  return lines.join('\n');
}
