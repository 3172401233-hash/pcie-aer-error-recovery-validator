import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AER_CATALOG, normalizeSeverity } from '../src/aer-catalog.js';
import { runFile, runInline, device } from './helpers.js';

test('AER catalog covers correctable, non-fatal and fatal codes', () => {
  for (const code of ['receiver_error', 'bad_dllp', 'replay_num_rollover', 'replay_timer_timeout', 'advisory_non_fatal']) {
    assert.equal(AER_CATALOG[code].defaultSeverity, 'correctable', code);
  }
  assert.equal(AER_CATALOG.unsupported_request.defaultSeverity, 'non_fatal');
  assert.equal(AER_CATALOG.bad_tlp.defaultSeverity, 'non_fatal');
  assert.equal(AER_CATALOG.data_link_protocol_error.defaultSeverity, 'fatal');
  assert.equal(AER_CATALOG.surprise_down.defaultSeverity, 'fatal');

  assert.equal(normalizeSeverity('correctable'), 'correctable');
  assert.equal(normalizeSeverity('Non-Fatal'), 'non_fatal');
  assert.equal(normalizeSeverity('nonfatal'), 'non_fatal');
  assert.equal(normalizeSeverity('FATAL'), 'fatal');
  assert.throws(() => normalizeSeverity('catastrophic'), /Unknown AER severity/);
});

test('scenario 01: correctable-only AER stays degraded and needs no reinit order', () => {
  const report = runFile('01-correctable-only.json');

  assert.equal(report.verdict.status, 'pass');
  assert.equal(report.summary.aerEvents.correctable, 2);
  assert.equal(report.summary.aerEvents.non_fatal, 0);
  assert.equal(report.summary.aerEvents.fatal, 0);
  assert.equal(report.summary.erroneousAccesses, 0);
  assert.equal(report.summary.residualMappings, 0);
  assert.deepEqual(report.reinitializationOrder, []);

  assert.equal(device(report, 'ep0').availability, 'degraded');
  assert.equal(device(report, 'ep0').state, 'aer-correctable');
  assert.equal(device(report, 'ep0').aerCounts.correctable, 2);
  assert.equal(device(report, 'rp0').availability, 'available');
});

test('unknown AER code emits a warning but supplied severity still drives availability', () => {
  const report = runInline(
    [{ type: 'aer_error', deviceId: 'ep0', severity: 'fatal', code: 'some_future_aer_code' }],
    { queues: [], mappings: [] },
  );

  assert.ok(report.warnings.some((warning) => /Unknown AER code 'some_future_aer_code'/.test(warning.message)));
  assert.equal(report.aerEvents[0].code, 'some_future_aer_code');
  assert.equal(report.aerEvents[0].severity, 'fatal');
  assert.equal(device(report, 'ep0').availability, 'unavailable');
  assert.equal(report.verdict.status, 'fail');
});
