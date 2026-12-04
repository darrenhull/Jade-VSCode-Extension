'use strict';

const { createHash } = require('node:crypto');

const maxRows = 1000;
const maxBaselines = 20;
const fields = ['calls', 'selfElapsedMilliseconds', 'totalElapsedMilliseconds'];
const cleanName = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const keyOf = ({ schema, class: owner, method }) => JSON.stringify([schema, owner, method]);
const targetKey = value => typeof value === 'string' && value.length && value.length <= 2048
  ? createHash('sha256').update(value).digest('hex') : undefined;
const revision = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value || '') ? value : undefined;
const stateKey = 'jadeNative.testProfileBaselines.v1';

function cleanRow(row) {
  if (!row || ![row.schema, row.class, row.method].every(cleanName) || !fields.every(field => count(row[field]))) return;
  const { schema, class: owner, method, calls, selfElapsedMilliseconds, totalElapsedMilliseconds } = row;
  return { schema, class: owner, method, calls, selfElapsedMilliseconds, totalElapsedMilliseconds };
}

function baselineKey(project, identity) {
  const uri = project?.folder?.uri?.toString();
  if (typeof uri !== 'string' || !uri || ![identity.schema, identity.class, identity.method].every(cleanName)) return;
  return createHash('sha256').update(JSON.stringify([uri, keyOf(identity)])).digest('hex');
}

function saveable(profile) {
  return profile.status === 'Profile complete' && profile.successful &&
    profile.rows.length > 0 && profile.rows.length <= maxRows;
}

function readBaseline(state, key) {
  if (!key) return;
  const entry = state?.get(stateKey)?.[key];
  if (!Array.isArray(entry?.rows) || !entry.rows.length || entry.rows.length > maxRows) return;
  const rows = entry.rows.map(cleanRow);
  if (rows.some(row => !row) || new Set(rows.map(keyOf)).size !== rows.length) return;
  return { rows, target: /^[a-f0-9]{64}$/u.test(entry.target || '') ? entry.target : undefined,
    revision: revision(entry.revision), capturedAt: count(entry.capturedAt) && entry.capturedAt <= 8640000000000000 ? entry.capturedAt : undefined };
}

async function saveBaseline(state, key, profile) {
  if (!state || !key || !saveable(profile)) return false;
  const previous = Object.entries(state.get(stateKey) || {}).filter(([id]) => id !== key && /^[a-f0-9]{64}$/u.test(id));
  const next = { rows: profile.rows, target: profile.target, revision: profile.revision, capturedAt: Date.now() };
  await state.update(stateKey, Object.fromEntries([[key, next], ...previous.slice(0, maxBaselines - 1)]));
  return true;
}

function compareProfiles(baseline, current) {
  if (!baseline || !current.rows.length) return;
  const partial = current.status === 'Partial profile';
  const before = new Map(baseline.rows.map(row => [keyOf(row), row]));
  const after = new Map(current.rows.map(row => [keyOf(row), row]));
  const keys = partial ? [...after.keys()] : [...new Set([...after.keys(), ...before.keys()])];
  const rows = keys.map(key => {
    const old = before.get(key), next = after.get(key), row = next || old;
    return { row, before: old, after: next, deltas: Object.fromEntries(fields.map(field =>
      [field, (next?.[field] ?? 0) - (old?.[field] ?? 0)])) };
  });
  rows.sort((a, b) => b.deltas.selfElapsedMilliseconds - a.deltas.selfElapsedMilliseconds || keyOf(a.row).localeCompare(keyOf(b.row)));
  const notices = [];
  if (partial) notices.push('Partial capture: only methods present in the current capture are compared. Missing rows are not treated as zero.');
  if (current.test !== 'Test passed') notices.push('The current test did not pass. Timings may not represent the same work.');
  if (!baseline.target || !current.target) notices.push('Working target could not be verified for both captures.');
  else if (baseline.target !== current.target) notices.push('Working targets differ. Treat these differences as diagnostic only.');
  return { rows, notices, baseline, verifiedTarget: !!baseline.target && baseline.target === current.target };
}

module.exports = { cleanRow, fields, keyOf, targetKey, revision, baselineKey, saveable, readBaseline, saveBaseline, compareProfiles };
