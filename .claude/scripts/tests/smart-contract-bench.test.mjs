import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BENCH_APP, BENCH_COMPANY, BENCH_REPO, TAXONOMY, categorize, configureExecutor, createWorkspace, findingsToSarif,
  incompleteReason, ledgerFindings, resolveTargetPath, seedCompany,
} from '../smart-contract-audit/bench.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'bench-test-'));

function evmTarget() {
  const dir = tmp();
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'Vault.sol'), 'pragma solidity ^0.8.0;\ncontract Vault {}\n');
  writeFileSync(join(dir, 'src', 'Token.sol'), 'pragma solidity ^0.8.0;\ncontract Token {}\n');
  return dir;
}

test('seeding writes a schema-valid company, application and repo whose checkout is a copy of the target', () => {
  const target = evmTarget();
  const ws = createWorkspace();
  try {
    assert.ok(lstatSync(join(ws, 'node_modules')).isSymbolicLink(), 'node_modules is symlinked, not copied');
    assert.ok(!existsSync(join(ws, 'company-profile', 'example-co')), 'other companies are not copied');
    const seeded = seedCompany(ws, { target, chain: 'ethereum', now: '2026-11-29T00:00:00Z', runId: 'run_01M8M33YSP004SQAKJNKXSB1V6' });
    assert.equal(seeded.companyId, BENCH_COMPANY);
    assert.deepEqual(seeded.files, ['src/Token.sol', 'src/Vault.sol']);
    const repo = JSON.parse(readFileSync(join(ws, 'applications', BENCH_APP, 'repos', `${BENCH_REPO}.json`), 'utf8'));
    assert.deepEqual(repo.languages, ['solidity']);
    assert.match(repo.pinnedCommit, /^[a-f0-9]{40}$/);
    assert.equal(readFileSync(join(ws, repo.localCheckout, 'src', 'Vault.sol'), 'utf8'), readFileSync(join(target, 'src', 'Vault.sol'), 'utf8'));
    configureExecutor(ws, seeded.companyId);
    const executor = JSON.parse(readFileSync(join(ws, 'company-profile', seeded.companyId, 'sdlc', 'executor.json'), 'utf8'));
    assert.equal(executor.static.provider, 'docker');
    assert.equal(executor.runtime.provider, 'none');
    const files = [...seeded.written, `company-profile/${seeded.companyId}/sdlc/executor.json`];
    const v = spawnSync(process.execPath, ['.claude/scripts/validate-data.mjs', ...files], { cwd: ws, encoding: 'utf8' });
    assert.equal(v.status, 0, v.stdout + v.stderr);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test('a Solana target is seeded with rust and cargo', () => {
  const target = tmp();
  mkdirSync(join(target, 'src'));
  writeFileSync(join(target, 'Cargo.toml'), '[package]\nname = "p"\n');
  writeFileSync(join(target, 'src', 'lib.rs'), 'pub fn f() {}\n');
  const real = createWorkspace();
  try {
    seedCompany(real, { target, chain: 'solana' });
    const repo = JSON.parse(readFileSync(join(real, 'applications', BENCH_APP, 'repos', `${BENCH_REPO}.json`), 'utf8'));
    assert.deepEqual(repo.languages, ['rust']);
    assert.equal(repo.buildSystem, 'cargo');
  } finally {
    rmSync(real, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test('ledgerFindings keeps the latest version of each finding and drops refuted or closed ones', () => {
  const lines = [
    { kind: 'observation', id: 'obs_1' },
    { kind: 'finding', id: 'fnd_A', status: 'open', title: 'first' },
    { kind: 'finding', id: 'fnd_A', status: 'triaged', title: 'second', supersedes: 'fnd_A' },
    { kind: 'finding', id: 'fnd_B', status: 'false-positive' },
    { kind: 'finding', id: 'fnd_C', status: 'open' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n';
  const got = ledgerFindings(lines);
  assert.deepEqual(got.map((f) => [f.id, f.title || null]), [['fnd_A', 'second'], ['fnd_C', null]]);
});

test('categorize maps workflow classes, analyser rule ids and wording into the evaluation taxonomy', () => {
  assert.equal(categorize({ title: '[reentrancy] Vault.withdraw sends ether before updating balances' }, 'ethereum'), 'reentrancy');
  assert.equal(categorize({ title: '[access-control] anyone can call setOwner' }, 'ethereum'), 'access_control');
  assert.equal(categorize({ title: 'x', source: { ruleId: 'unchecked-lowlevel' } }, 'ethereum'), 'unchecked_low_level_calls');
  assert.equal(categorize({ title: 'x', source: { ruleId: 'weak-prng' } }, 'ethereum'), 'bad_randomness');
  assert.equal(categorize({ title: 'Integer overflow in balance update' }, 'ethereum'), 'arithmetic');
  assert.equal(categorize({ title: 'Outcome depends on block.timestamp' }, 'ethereum'), 'time_manipulation');
  assert.equal(categorize({ title: 'Signature can be replayed across chains' }, 'ethereum'), 'crypto_verification');
  assert.equal(categorize({ title: 'Something unusual' }, 'ethereum'), 'other');
  assert.equal(categorize({ title: '[missing-signer] authority is not required to sign' }, 'solana'), 'signer_authorization');
  assert.equal(categorize({ title: '[owner-check] vault account owner not verified' }, 'solana'), 'owner_checks');
  assert.equal(categorize({ title: '[sysvar-address] rent sysvar not verified' }, 'solana'), 'sysvar_address_checking');
  assert.equal(categorize({ title: 'Non-canonical bump accepted for the PDA' }, 'solana'), 'bump_seed_canonicalization');
  for (const chain of Object.keys(TAXONOMY)) for (const c of TAXONOMY[chain]) assert.equal(categorize({ title: `[${c}] t` }, chain), c);
});

test('resolveTargetPath strips checkout prefixes and resolves bare file names', () => {
  const targetFiles = ['src/Token.sol', 'src/Vault.sol'];
  const checkoutPrefix = `applications/${BENCH_APP}/repos/${BENCH_REPO}/`;
  assert.equal(resolveTargetPath('src/Vault.sol', { targetFiles }), 'src/Vault.sol');
  assert.equal(resolveTargetPath(`./${checkoutPrefix}src/Vault.sol`, { targetFiles, checkoutPrefix }), 'src/Vault.sol');
  assert.equal(resolveTargetPath('/abs/target/src/Token.sol', { targetFiles, targetDir: '/abs/target' }), 'src/Token.sol');
  assert.equal(resolveTargetPath('Vault.sol', { targetFiles }), 'src/Vault.sol');
  assert.equal(resolveTargetPath('Missing.sol', { targetFiles }), null);
});

test('findingsToSarif writes SARIF 2.1.0 with target-relative locations, taxonomy categories and cost', () => {
  const findings = [
    {
      id: 'fnd_A', kind: 'finding', title: '[reentrancy] Vault.withdraw re-enters before the balance is zeroed', severity: 'high', confidence: 'confirmed',
      source: { kind: 'sarif', tool: 'Slither', ruleId: 'reentrancy-eth' }, fingerprint: 'a'.repeat(64),
      location: { path: `applications/${BENCH_APP}/repos/${BENCH_REPO}/src/Vault.sol`, startLine: 20, endLine: 24 },
      description: 'The external call precedes the state update.\n\nExploit scenario: an attacker contract re-enters withdraw from receive() and drains the vault.\n\nRemediation: zero the balance before the call and add nonReentrant.',
    },
    { id: 'fnd_B', title: 'Unchecked send result', severity: 'medium', location: { path: 'Token.sol:7' }, description: 'send() return value ignored' },
    { id: 'fnd_C', title: '[reentrancy] duplicate at the same line, lower severity', severity: 'low', location: { path: 'src/Vault.sol', startLine: 20 } },
    { id: 'fnd_D', title: '[arithmetic] no such file', severity: 'high', location: { path: 'lib/Other.sol', startLine: 3 } },
  ];
  const sarif = findingsToSarif(findings, {
    chain: 'ethereum', costUsd: 1.25, targetFiles: ['src/Token.sol', 'src/Vault.sol'],
    checkoutPrefix: `applications/${BENCH_APP}/repos/${BENCH_REPO}/`, invocation: { executionSuccessful: true, outcome: 'success' },
  });
  assert.equal(sarif.version, '2.1.0');
  const run = sarif.runs[0];
  assert.equal(run.properties.costUsd, 1.25);
  assert.equal(run.results.length, 2, 'the duplicate and the unplaceable finding are dropped');
  const [a, b] = run.results;
  assert.equal(a.locations[0].physicalLocation.artifactLocation.uri, 'src/Vault.sol');
  assert.deepEqual(a.locations[0].physicalLocation.region, { startLine: 20, endLine: 24 });
  assert.equal(a.level, 'error');
  assert.equal(a.properties.category, 'reentrancy');
  assert.equal(a.properties.severity, 'high');
  assert.match(a.properties.exploitScenario, /attacker contract re-enters/);
  assert.match(a.properties.remediation, /nonReentrant/);
  assert.ok(!/^\[/.test(a.message.text), 'the class tag is not repeated in the message');
  assert.equal(b.locations[0].physicalLocation.artifactLocation.uri, 'src/Token.sol');
  assert.deepEqual(b.locations[0].physicalLocation.region, { startLine: 7, endLine: 7 });
  assert.equal(b.level, 'warning');
  assert.equal(b.properties.category, 'unchecked_low_level_calls');
  assert.ok(b.properties.remediation.length > 0, 'a default remediation is supplied');
  for (const r of run.results) assert.equal(run.tool.driver.rules[r.ruleIndex].id, r.ruleId);
});

test('an empty ledger converts to a valid SARIF log with no results', () => {
  const sarif = findingsToSarif([], { chain: 'solana', invocation: { executionSuccessful: false, outcome: 'error', reason: 'x' } });
  assert.deepEqual(sarif.runs[0].results, []);
  assert.equal(sarif.runs[0].properties.costUsd, 0);
  assert.equal(sarif.runs[0].invocations[0].executionSuccessful, false);
});

test('a single-file target places a finding without a usable path on that file', () => {
  const sarif = findingsToSarif([{ title: '[front-running] approve race', severity: 'medium' }], { chain: 'ethereum', targetFiles: ['Contract.sol'] });
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'Contract.sol');
  assert.equal(sarif.runs[0].results[0].properties.category, 'front_running');
});

test('the CLI refuses bad arguments with exit 2', () => {
  const r = spawnSync(process.execPath, ['.claude/scripts/smart-contract-audit/bench.mjs', '--target', 'relative', '--chain', 'ethereum', '--out', '/tmp/x.sarif'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  const r2 = spawnSync(process.execPath, ['.claude/scripts/smart-contract-audit/bench.mjs', '--target', tmpdir(), '--chain', 'bitcoin', '--out', '/tmp/x.sarif'], { encoding: 'utf8' });
  assert.equal(r2.status, 2);
});

const okRun = (over = {}) => ({ code: 0, timedOut: false, timeoutMinutes: 19, result: { outcome: 'success', outcomeReason: null, result: 'done', workflowRun: { name: 'audit-smart-contracts', launched: true, status: 'completed', failedAgents: 0 }, ...over } });

test('incompleteReason accepts only a workflow that ran to completion', () => {
  assert.equal(incompleteReason(okRun()), null);
  assert.equal(incompleteReason(okRun({ workflowRun: null })), null, 'OpenCode runs carry no workflowRun');
});

test('incompleteReason flags budget, background, failed-agent, timeout and missing-result runs', () => {
  assert.match(incompleteReason(okRun({ outcome: 'max-budget', outcomeReason: 'the budget of 5 USD was reached' })), /max-budget.*budget/);
  assert.match(incompleteReason(okRun({ workflowRun: { launched: true, status: null, failedAgents: 0 } })), /still running in the background/);
  assert.match(incompleteReason(okRun({ workflowRun: { launched: true, status: 'completed', failedAgents: 2 } })), /failedAgents=2/);
  assert.match(incompleteReason({ code: 1, timedOut: true, timeoutMinutes: 19, result: null }), /time limit/);
  assert.match(incompleteReason({ code: 1, timedOut: false, result: null }), /without a result/);
});

test('incompleteReason flags a plan-only run from the workflow return value, or the ledger observation when it is unknown', () => {
  const ret = (...reasons) => ({ repos: 1, candidates: 0, skipped: reasons.map((reason) => ({ reason })) });
  assert.match(incompleteReason(okRun({ workflowResult: ret('Toolchain or sandbox executor unavailable: docker missing') })), /plan-only/);
  assert.match(incompleteReason(okRun({ workflowResult: ret('No in-scope repositories contain smart contracts') })), /plan-only/);
  const obs = JSON.stringify({ kind: 'observation', title: 'Smart-contract audit could not run: sandbox executor unavailable', description: '' });
  assert.match(incompleteReason(okRun(), obs + '\n'), /plan-only/);
  assert.equal(incompleteReason(okRun(), JSON.stringify({ kind: 'observation', title: 'Slither ran clean', description: '' }) + '\n'), null);
});

test('incompleteReason accepts analysed runs whatever the closing prose or finding titles say', () => {
  const ret = (...reasons) => ({ repos: 1, candidates: 6, accepted: 0, skipped: reasons.map((reason) => ({ reason })) });
  const prose = 'The workflow completed, but the contracts were not actually scanned: Slither could not run (plan-only).';
  assert.equal(incompleteReason(okRun({ result: prose, workflowResult: ret('No candidate survived refutation') })), null);
  assert.equal(incompleteReason(okRun({ result: prose, workflowResult: ret('No candidate findings produced') })), null);
  assert.equal(incompleteReason(okRun({ result: prose, workflowResult: ret() })), null);
  const fnd = JSON.stringify({ kind: 'finding', id: 'fnd_x', title: '[reentrancy] refund could not run twice' });
  const obs = JSON.stringify({ kind: 'observation', title: 'EVM static analysis not run: Slither executor failure, audit could not run Slither', description: '' });
  assert.equal(incompleteReason(okRun({ result: prose }), `${obs}\n${fnd}\n`), null, 'a run that wrote findings analysed the code');
});
