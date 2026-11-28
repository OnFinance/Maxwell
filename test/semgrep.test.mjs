import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit } from '../src/audit.mjs';
import { discover } from '../src/discover.mjs';
import { reviewerPrompt } from '../src/prompts.mjs';
import {
  ensureRuleSet, listRuleFiles, parseSemgrep, RULE_SETS, semgrepArgs, semgrepHints,
} from '../src/semgrep.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');
const fakeSemgrep = path.join(fixtures, 'fake-semgrep.mjs');

/** A rules cache pre-seeded the way an offline host would seed it, so no test touches the network. */
function seededRulesDir(tmp) {
  const dir = path.join(tmp, 'rules');
  for (const sets of Object.values(RULE_SETS)) {
    for (const set of sets) {
      const root = path.join(dir, `${set.repo}@${set.commit}`);
      for (const d of set.dirs) {
        fs.mkdirSync(path.join(root, d, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(root, d, 'a.yaml'), 'rules: []\n');
        fs.writeFileSync(path.join(root, d, 'nested', 'b.yml'), 'rules: []\n');
        fs.writeFileSync(path.join(root, d, 'a.sol'), '// rule test fixture\n');
      }
      fs.writeFileSync(path.join(root, '.maxwell-pinned'), `${set.url} ${set.commit}\n`);
    }
  }
  return dir;
}

test('rule sets are pinned to full commits of the expected upstream repositories', () => {
  assert.match(RULE_SETS.ethereum[0].url, /Decurity\/semgrep-smart-contracts$/);
  assert.deepEqual(RULE_SETS.ethereum[0].dirs, ['solidity/security']);
  assert.match(RULE_SETS.solana[0].url, /semgrep\/semgrep-rules$/);
  assert.deepEqual(RULE_SETS.solana[0].dirs, ['rust']);
  for (const sets of Object.values(RULE_SETS)) for (const s of sets) assert.match(s.commit, /^[0-9a-f]{40}$/);
});

test('semgrepArgs runs offline over explicit targets', () => {
  const args = semgrepArgs(['/r/a.yaml', '/r/b.yml'], ['/t/A.sol']);
  assert.equal(args[0], 'scan');
  for (const flag of ['--json', '--metrics=off', '--disable-version-check']) assert.ok(args.includes(flag));
  assert.deepEqual(args.slice(-2), ['--', '/t/A.sol']);
  assert.equal(args.filter((a) => a === '--config').length, 2);
});

test('parseSemgrep maps results to discovered files and collects errors', () => {
  const stdout = JSON.stringify({
    results: [
      { check_id: 'a.b.rule-two', path: '/t/A.sol', start: { line: 9 }, end: { line: 11 }, extra: { message: 'm\n two' } },
      { check_id: 'a.b.rule-one', path: '/t/A.sol', start: { line: 4 }, end: { line: 2 }, extra: {} },
      { check_id: 'a.b.c', path: '/t/Other.sol', start: { line: 1 } },
      { check_id: 'a.b.c', path: '/t/A.sol', start: { line: 0 } },
    ],
    errors: [{ message: 'parse error' }],
  });
  const { hints, errors } = parseSemgrep(stdout, (p) => (p === '/t/A.sol' ? 'A.sol' : undefined));
  assert.deepEqual(hints, {
    'A.sol': [
      { line: 4, endLine: 4, label: 'semgrep rule-one' },
      { line: 9, endLine: 11, label: 'semgrep rule-two: m two' },
    ],
  });
  assert.deepEqual(errors, ['parse error']);
  assert.deepEqual(parseSemgrep('nope', () => 'x').errors, ['unparseable semgrep output']);
});

test('listRuleFiles keeps only yaml rule files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maxwell-web3-sg-'));
  try {
    const rules = seededRulesDir(tmp);
    const set = RULE_SETS.ethereum[0];
    const files = listRuleFiles([path.join(rules, `${set.repo}@${set.commit}`, 'solidity/security')]);
    assert.deepEqual(files.map((f) => path.basename(f)), ['a.yaml', 'b.yml']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureRuleSet uses the cache and refuses to fetch when fetching is disabled', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maxwell-web3-sg-'));
  try {
    const rules = seededRulesDir(tmp);
    const set = RULE_SETS.solana[0];
    assert.equal(await ensureRuleSet(set, { env: { MAXWELL_SEMGREP_RULES_DIR: rules } }), path.join(rules, `${set.repo}@${set.commit}`));
    const empty = path.join(tmp, 'empty');
    await assert.rejects(
      ensureRuleSet(set, { env: { MAXWELL_SEMGREP_RULES_DIR: empty, MAXWELL_SEMGREP_FETCH: '0' } }),
      /fetching is disabled/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('semgrepHints degrades gracefully when semgrep is missing, disabled or failing', async () => {
  const { root, files } = discover(path.join(fixtures, 'ethereum/vulnerable'), 'ethereum');
  const missing = await semgrepHints({ root, files, chain: 'ethereum', env: { MAXWELL_SEMGREP_BIN: '/no/such/semgrep' } });
  assert.equal(missing.status, 'unavailable');
  assert.deepEqual(missing.hints, {});
  const disabled = await semgrepHints({ root, files, chain: 'ethereum', env: { MAXWELL_SEMGREP: '0' } });
  assert.equal(disabled.status, 'disabled');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maxwell-web3-sg-'));
  try {
    const noRules = await semgrepHints({
      root, files, chain: 'ethereum',
      env: { ...process.env, MAXWELL_SEMGREP_BIN: fakeSemgrep, MAXWELL_SEMGREP_RULES_DIR: path.join(tmp, 'x'), MAXWELL_SEMGREP_FETCH: '0' },
    });
    assert.equal(noRules.status, 'failed');
    assert.match(noRules.notes.join('\n'), /fetching is disabled/);
    const failing = await semgrepHints({
      root, files, chain: 'ethereum',
      env: { ...process.env, MAXWELL_SEMGREP_BIN: fakeSemgrep, MAXWELL_SEMGREP_RULES_DIR: seededRulesDir(tmp), FAKE_SEMGREP_MODE: 'fail' },
    });
    assert.equal(failing.status, 'failed');
    assert.match(failing.notes.join('\n'), /bad rule/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('semgrep matches become reviewer hints, not findings', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maxwell-web3-sg-'));
  try {
    const log = path.join(tmp, 'argv.json');
    const env = {
      ...process.env,
      MAXWELL_SEMGREP_BIN: fakeSemgrep,
      MAXWELL_SEMGREP_RULES_DIR: seededRulesDir(tmp),
      FAKE_SEMGREP_LOG: log,
      MAXWELL_EVAL_BUDGET_USD: '1',
    };
    const target = path.join(fixtures, 'ethereum/vulnerable');
    const { root, files } = discover(target, 'ethereum');
    const res = await semgrepHints({ root, files, chain: 'ethereum', env });
    assert.equal(res.status, 'ran');
    assert.deepEqual(Object.keys(res.hints), ['Vault.sol']);
    assert.equal(res.hints['Vault.sol'][0].line, 15);
    const argv = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.deepEqual(argv.slice(argv.indexOf('--') + 1), [path.join(root, 'Vault.sol')], 'only in-scope files scanned');
    assert.equal(argv.filter((a) => a === '--config').length, 2);

    const prompts = [];
    const sarif = await audit({
      target, chain: 'ethereum', env,
      runner: async (args) => {
        prompts.push(args.prompt);
        return { ok: true, costUsd: 0.01, output: { findings: [] } };
      },
    });
    assert.match(prompts[0], /semgrep fake-low-level-call: low-level call with value: lines 15/);
    assert.equal(sarif.runs[0].results.length, 0, 'a semgrep match alone is never reported');
    assert.equal(sarif.runs[0].properties.semgrep.status, 'ran');
    assert.equal(sarif.runs[0].properties.semgrep.version, '1.0.0-fake');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
