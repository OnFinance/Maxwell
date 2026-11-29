import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Run the workflow body the same way both runtimes do: as an async function with the documented globals.
const source = readFileSync('.claude/workflows/audit-smart-contracts.js', 'utf8')
  .replace(/^\s*export\s+const\s+meta\s*=/m, 'const meta =');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const makeBody = () => new AsyncFunction('agent', 'pipeline', 'parallel', 'phase', 'log', 'args', 'budget', 'workflow', source);

const parallel = (thunks) => Promise.all(thunks.map((t) => Promise.resolve().then(t)));
const noop = () => {};

function harness(responders) {
  const calls = [];
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, phase: opts.phase, agentType: opts.agentType });
    const r = responders[opts.label];
    return typeof r === 'function' ? r(prompt, opts) : (r ?? null);
  };
  return { agent, calls };
}

test('rejects a missing or malformed companyId before any agent call', async () => {
  const { agent } = harness({});
  await assert.rejects(makeBody()(agent, parallel, parallel, noop, noop, {}, {}, noop), /companyId/);
  await assert.rejects(makeBody()(agent, parallel, parallel, noop, noop, { companyId: 'Bad_ID' }, {}, noop), /companyId/);
});

test('an unavailable toolchain records a plan-only observation and writes no findings', async () => {
  const { agent, calls } = harness({
    scout: { repos: [{ appId: 'dex', repoId: 'dex-contracts', chain: 'evm' }], toolchainReady: false, unavailableReason: 'no sandbox executor' },
    'plan-only observation': { observations: 1, findings: 0 },
  });
  const res = await makeBody()(agent, parallel, parallel, noop, noop, { companyId: 'acme' }, {}, noop);
  const labels = calls.map((c) => c.label);
  assert.deepEqual(labels, ['scout', 'plan-only observation']);
  assert.equal(res.findings, 0);
  assert.ok(res.skipped.some((s) => /unavailable/i.test(s.reason)));
});

test('a dry run analyses and refutes but never reaches the ledger', async () => {
  const candidate = { class: 'reentrancy', severity: 'high', confidence: 'needs_validation', appId: 'dex', repoId: 'dex-contracts', location: 'Vault.sol:20', rule: 'reentrancy-eth', sourceKind: 'sarif' };
  const { agent, calls } = harness({
    scout: { repos: [{ appId: 'dex', repoId: 'dex-contracts', chain: 'evm', pinnedCommit: 'a'.repeat(40) }], toolchainReady: true },
    'analyse dex/dex-contracts': { candidates: [candidate] },
    'reproduce exploits': { candidates: [{ ...candidate, confidence: 'confirmed', exploitReproduced: true, evidenceRef: 'evi' }] },
    refute: { candidates: [{ ...candidate, confidence: 'confirmed', exploitReproduced: true, evidenceRef: 'evi' }] },
  });
  const res = await makeBody()(agent, parallel, parallel, noop, noop, { companyId: 'acme', dryRun: true }, {}, noop);
  const labels = calls.map((c) => c.label);
  assert.ok(labels.includes('refute'));
  assert.ok(!labels.includes('ledger'), 'dry run must not write to the ledger');
  assert.equal(res.accepted, 1);
  assert.ok(res.skipped.some((s) => /dry run/i.test(s.reason)));
});

test('phases run in order and only refuter-accepted findings reach the ledger', async () => {
  const c1 = { class: 'reentrancy', severity: 'critical', confidence: 'needs_validation', appId: 'dex', repoId: 'r', location: 'V.sol:20', rule: 'reentrancy-eth', sourceKind: 'sarif' };
  const c2 = { class: 'access-control', severity: 'high', confidence: 'needs_validation', appId: 'dex', repoId: 'r', location: 'V.sol:40', rule: 'suicidal', sourceKind: 'sarif' };
  const proven = [{ ...c1, confidence: 'confirmed', exploitReproduced: true, evidenceRef: 'e1' }, { ...c2, confidence: 'needs_validation' }];
  const phases = [];
  const { agent, calls } = harness({
    scout: { repos: [{ appId: 'dex', repoId: 'r', chain: 'evm' }], toolchainReady: true },
    'analyse dex/r': { candidates: [c1, c2] },
    'reproduce exploits': { candidates: proven },
    refute: { candidates: [proven[0]] }, // only the reproduced critical survives
    ledger: { findings: 1, observations: 0 },
    report: { sectionUpdated: true },
  });
  const res = await makeBody()(agent, parallel, parallel, (t) => phases.push(t), noop, { companyId: 'acme' }, {}, noop);
  assert.deepEqual(phases, ['Scout', 'Toolchain', 'Analyse', 'Prove', 'Refute', 'Dedup', 'Ledger', 'Report']);
  assert.equal(res.candidates, 2);
  assert.equal(res.accepted, 1);
  assert.equal(res.findings, 1);
  assert.ok(calls.map((c) => c.label).includes('report'));
});

test('duplicate candidates are dropped by fingerprint before the ledger', async () => {
  const dup = { class: 'reentrancy', severity: 'low', confidence: 'needs_validation', appId: 'dex', repoId: 'r', location: 'V.sol:20', rule: 'reentrancy-eth', sourceKind: 'sarif' };
  const { agent } = harness({
    scout: { repos: [{ appId: 'dex', repoId: 'r', chain: 'evm' }], toolchainReady: true },
    'analyse dex/r': { candidates: [dup, { ...dup }] },
    refute: { candidates: [dup, { ...dup }] },
    ledger: { findings: 1, observations: 0 },
    report: { sectionUpdated: true },
  });
  const res = await makeBody()(agent, parallel, parallel, noop, noop, { companyId: 'acme' }, {}, noop);
  assert.equal(res.accepted, 1, 'the two identical fingerprints collapse to one');
});
