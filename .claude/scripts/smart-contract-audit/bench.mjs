#!/usr/bin/env node
// Benchmark adapter for the audit-smart-contracts workflow. It drives the existing workflow; it is not an auditor.
// Usage: node .claude/scripts/smart-contract-audit/bench.mjs --target <absolute dir> --chain ethereum|solana --out <file>
//        [--model <m>] [--budget-usd <n>] [--timeout-minutes <n>] [--keep]
// For one target it:
//   1. copies this workspace to a fresh temporary directory (node_modules symlinked), so concurrent runs never share
//      a ledger, an executor file or session exports;
//   2. seeds a throwaway company profile with one application and one repository record whose checkout is a copy of
//      --target and whose languages match --chain;
//   3. configures the docker static executor for that company with sandbox/connect.mjs (runtime executor none);
//   4. runs the workflow headlessly through run-headless.mjs, capped at MAXWELL_EVAL_BUDGET_USD (or --budget-usd) and
//      killed after --timeout-minutes (default 19, under the 20-minute evaluation limit);
//   5. converts the findings the run appended to the company's soc/main.jsonl into SARIF 2.1.0 (sarif-findings skill),
//      with properties.category in the evaluation taxonomy, and writes it to --out;
//   6. deletes the temporary copy (unless --keep).
// MAXWELL_EVAL_HARNESS (claude-code|opencode) and MAXWELL_EVAL_MODEL select run-headless's --harness and --model; the
// child run gets MAXWELL_EVAL=1, which makes the workflow skip phases that do not change findings (Report).
// Exit: 0 only when the workflow ran to completion (SARIF written, possibly with no results because the code is clean);
// 1 when the run is incomplete (budget exhausted, timeout, still running in the background, failed agent, plan-only
// because the workflow stopped before analysing: no executor, no repository list; read from run-headless
// workflowResult.skipped, never from prose) or setup failed: the reason is on stderr and no SARIF is written, so
// a stopped run can never be read as a clean result; 2 usage.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ulid } from '../../hooks/lib.mjs';

export const WORKSPACE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const WORKFLOW = 'audit-smart-contracts';
export const BENCH_COMPANY = 'bench-audit';
export const BENCH_APP = 'bench-app';
export const BENCH_REPO = 'bench-target';
const DRIVER = { name: 'maxwell-audit-smart-contracts', version: '0.1.0', informationUri: 'https://github.com/OnFinance/Maxwell' };
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

// ---------------------------------------------------------------------------------------------------------------
// Taxonomy mapping
// ---------------------------------------------------------------------------------------------------------------
export const TAXONOMY = {
  ethereum: ['access_control', 'arithmetic', 'bad_randomness', 'denial_of_service', 'front_running', 'reentrancy', 'short_addresses', 'time_manipulation', 'unchecked_low_level_calls', 'crypto_verification', 'upgradeability', 'governance', 'accounting', 'other'],
  solana: ['signer_authorization', 'account_data_matching', 'owner_checks', 'type_cosplay', 'initialization', 'arbitrary_cpi', 'duplicate_mutable_accounts', 'bump_seed_canonicalization', 'pda_sharing', 'closing_accounts', 'sysvar_address_checking', 'other'],
};

// Class names used by the smart-contract-audit skill (references/vulnerability-classes.md) and their aliases.
const CLASS_ALIASES = {
  ethereum: {
    reentrancy: 'reentrancy', 'access-control': 'access_control', arithmetic: 'arithmetic',
    'unchecked-low-level-calls': 'unchecked_low_level_calls', 'bad-randomness': 'bad_randomness',
    'denial-of-service': 'denial_of_service', 'front-running': 'front_running', 'time-manipulation': 'time_manipulation',
    'short-addresses': 'short_addresses', 'crypto-verification': 'crypto_verification', upgradeability: 'upgradeability',
    governance: 'governance', accounting: 'accounting', other: 'other',
  },
  solana: {
    'missing-signer': 'signer_authorization', 'signer-authorization': 'signer_authorization',
    'account-data-matching': 'account_data_matching', 'owner-check': 'owner_checks', 'owner-checks': 'owner_checks',
    'type-cosplay': 'type_cosplay', initialization: 'initialization', 'arbitrary-cpi': 'arbitrary_cpi',
    'duplicate-mutable-accounts': 'duplicate_mutable_accounts', 'bump-seed-canonicalization': 'bump_seed_canonicalization',
    'pda-sharing': 'pda_sharing', 'closing-accounts': 'closing_accounts', 'sysvar-address': 'sysvar_address_checking',
    'sysvar-address-checking': 'sysvar_address_checking', other: 'other',
  },
};

// Slither detector ids (as emitted in SARIF ruleId) to the evaluation taxonomy.
const SLITHER_RULES = {
  'reentrancy-eth': 'reentrancy', 'reentrancy-no-eth': 'reentrancy', 'reentrancy-benign': 'reentrancy',
  'reentrancy-events': 'reentrancy', 'reentrancy-unlimited-gas': 'reentrancy',
  suicidal: 'access_control', 'arbitrary-send': 'access_control', 'arbitrary-send-eth': 'access_control',
  'arbitrary-send-erc20': 'access_control', 'arbitrary-send-erc20-permit': 'access_control', 'tx-origin': 'access_control',
  'unprotected-upgrade': 'upgradeability', 'controlled-delegatecall': 'access_control', 'delegatecall-loop': 'access_control',
  'protected-vars': 'access_control', 'missing-zero-check': 'access_control',
  'divide-before-multiply': 'arithmetic', 'incorrect-shift': 'arithmetic', 'tautology': 'arithmetic',
  'unchecked-lowlevel': 'unchecked_low_level_calls', 'unchecked-send': 'unchecked_low_level_calls',
  'unchecked-transfer': 'unchecked_low_level_calls', 'low-level-calls': 'unchecked_low_level_calls',
  'weak-prng': 'bad_randomness', 'calls-loop': 'denial_of_service', 'locked-ether': 'denial_of_service',
  'msg-value-loop': 'denial_of_service', 'costly-loop': 'denial_of_service', timestamp: 'time_manipulation',
  'encode-packed-collision': 'crypto_verification', 'uninitialized-state': 'other', 'uninitialized-storage': 'other',
};

// Ordered keyword patterns; the first hit wins. Checked against the rule id, then the title, then the description.
const PATTERNS = {
  ethereum: [
    ['reentrancy', /re-?entran/i],
    ['unchecked_low_level_calls', /unchecked[- _]?(low[- _]?level|call|send|return)|return value of (a )?(low[- _]level )?(call|send)|ignor\w* (the )?return (value|status)/i],
    ['bad_randomness', /randomness|\bprng\b|pseudo-?random|blockhash/i],
    ['time_manipulation', /time(stamp)?[- _]manipulation|block\.timestamp|\bnow\b.*(miner|validator)|timestamp dependen/i],
    ['short_addresses', /short[- _]address/i],
    ['front_running', /front[- _]?run|transaction[- _]order|race[- _]condition|sandwich|mempool/i],
    ['denial_of_service', /denial[- _]of[- _]service|\bdos\b|unbounded (loop|array|iteration)|gas limit|locked[- _]ether|griefing/i],
    ['upgradeability', /upgrad|proxy|storage (layout|collision)|uups|implementation contract/i],
    ['crypto_verification', /signature|ecrecover|replay|malleab|merkle|\bnonce\b|crypto(graphic)?[- _]verification|permit/i],
    ['governance', /governance|voting|\bvote|proposal|quorum|timelock/i],
    ['access_control', /access[- _]control|unauthori[sz]ed|authori[sz]ation|tx\.origin|only ?owner|missing (modifier|check on caller)|privileged|selfdestruct|suicid|delegatecall|unprotected/i],
    ['arithmetic', /overflow|underflow|arithmetic|integer|precision|rounding|truncat|division|divide/i],
    ['accounting', /accounting|share price|exchange rate|inflation attack|fee (calculation|accounting)|balance (mismatch|tracking)|donation/i],
  ],
  solana: [
    ['signer_authorization', /missing[- _]signer|signer[- _]authori[sz]ation|is_signer|not (required to )?sign|signer check/i],
    ['bump_seed_canonicalization', /bump|canonical/i],
    ['pda_sharing', /pda[- _]sharing|shared pda|pda seeds?/i],
    ['type_cosplay', /type[- _]cosplay|discriminator|account type confusion/i],
    ['duplicate_mutable_accounts', /duplicate[- _]mutable|same account (passed )?(twice|for)|aliasing/i],
    ['closing_accounts', /clos(e|ing)[- _]account|account (revival|closure)|revive/i],
    ['sysvar_address_checking', /sysvar/i],
    ['arbitrary_cpi', /arbitrary[- _]cpi|\bcpi\b|cross[- _]program invocation|program id (not )?(checked|verified)/i],
    ['owner_checks', /owner[- _]check|program[- _]owner|account owner|\.owner\b/i],
    ['initialization', /initiali[sz]|reinit/i],
    ['account_data_matching', /account[- _]data[- _]matching|has_one|account (substitution|mismatch)|data matching|constraint/i],
  ],
};

const normToken = (s) => String(s || '').trim().toLowerCase().replace(/[_\s]+/g, '-');

export function categorize(finding, chain) {
  const aliases = CLASS_ALIASES[chain];
  const taxonomy = TAXONOMY[chain];
  const ruleId = finding.source && finding.source.ruleId ? String(finding.source.ruleId) : '';
  const title = String(finding.title || '');
  const description = String(finding.description || '');
  // 1. An explicit class tag: "[reentrancy] ..." in the title, or a rule id that is itself a class.
  const tag = /^\s*\[([^\]]+)\]/.exec(title);
  for (const raw of [tag && tag[1], ruleId, ruleId.split(/[./:]/).pop()]) {
    if (!raw) continue;
    const t = normToken(raw);
    if (aliases[t]) return aliases[t];
    if (taxonomy.includes(t.replace(/-/g, '_'))) return t.replace(/-/g, '_');
  }
  // 2. A known analyser rule id.
  if (chain === 'ethereum') {
    const last = ruleId.split(/[./:]/).pop().toLowerCase();
    if (SLITHER_RULES[last]) return SLITHER_RULES[last];
  }
  // 3. Keyword patterns over the rule id, the title, then the description.
  for (const text of [ruleId, tag ? title.slice(tag[0].length) : title, description]) {
    if (!text) continue;
    for (const [cat, re] of PATTERNS[chain]) if (re.test(text)) return cat;
  }
  return 'other';
}

// ---------------------------------------------------------------------------------------------------------------
// Ledger -> SARIF
// ---------------------------------------------------------------------------------------------------------------
const DROPPED_STATUSES = new Set(['false-positive', 'duplicate', 'resolved']);

// The latest version of each finding (ids are stable across supersessions), without refuted or closed ones.
export function ledgerFindings(text) {
  const latest = new Map();
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || rec.kind !== 'finding' || typeof rec.id !== 'string') continue;
    if (rec.supersedes && latest.has(rec.supersedes) && rec.supersedes !== rec.id) latest.delete(rec.supersedes);
    latest.set(rec.id, rec);
  }
  return [...latest.values()].filter((f) => !DROPPED_STATUSES.has(f.status));
}

const LABELS = 'exploit(?:ation)?[ -]scenario|attack scenario|exploit|impact|remediation|recommendation|recommended fix|suggested fix|fix|mitigation|how (?:it was )?confirmed|evidence';
function section(text, names) {
  const re = new RegExp(`(?:^|\\n)\\s*(?:\\*\\*|#+\\s*)?(?:${names})(?:\\*\\*)?\\s*[:\\-–]\\s*(?:\\*\\*)?\\s*([\\s\\S]*?)(?=\\n\\s*(?:\\*\\*|#+\\s*)?(?:${LABELS})(?:\\*\\*)?\\s*[:\\-–]|$)`, 'i');
  const m = re.exec(text);
  return m ? m[1].trim() : '';
}

const DEFAULT_REMEDIATION = {
  reentrancy: 'Update state before external calls (checks-effects-interactions) and guard the function with a reentrancy lock.',
  access_control: 'Restrict the function to the intended authority with an explicit caller check or modifier; never authorise with tx.origin.',
  arithmetic: 'Use checked arithmetic (Solidity >=0.8 or SafeMath), validate bounds and multiply before dividing.',
  bad_randomness: 'Do not derive randomness from block data; use a verifiable randomness source or commit-reveal.',
  denial_of_service: 'Bound loops and arrays, prefer pull over push payments and do not let one failed call revert a shared path.',
  front_running: 'Remove the ordering dependency: commit-reveal, slippage and deadline limits, or approve-to-zero patterns.',
  time_manipulation: 'Do not let block.timestamp decide outcomes within the miner-tunable window; use block numbers or wide tolerances.',
  short_addresses: 'Validate msg.data length for functions that take address and amount arguments.',
  unchecked_low_level_calls: 'Check the return value of every low-level call, send and transfer, or use a safe wrapper that reverts.',
  crypto_verification: 'Verify signatures fully: bind chain id, contract and nonce, reject malleable signatures and zero-address recoveries.',
  upgradeability: 'Protect initialisers and upgrade functions, disable initialisers on implementations and keep storage layouts compatible.',
  governance: 'Snapshot voting power before proposals, enforce quorum and timelocks, and prevent flash-loaned voting power.',
  accounting: 'Keep internal accounting independent of raw balances and round in the protocol\'s favour.',
  signer_authorization: 'Require the authority account to sign (Signer<\'info> or an is_signer check).',
  account_data_matching: 'Match the account\'s stored keys to the expected authority (has_one or constraint).',
  owner_checks: 'Verify the account is owned by the expected program (typed Account<T> or an owner check).',
  type_cosplay: 'Check the account-type discriminator before deserialising (typed Account<T>).',
  initialization: 'Refuse to initialise an already-initialised account (#[account(init)] or an is_initialized check).',
  arbitrary_cpi: 'Verify the program id of every CPI target (Program<\'info, T> or an explicit key check).',
  duplicate_mutable_accounts: 'Require distinct keys for accounts that are both mutable.',
  bump_seed_canonicalization: 'Derive PDAs with the canonical bump (find_program_address or seeds with bump stored at init).',
  pda_sharing: 'Include a user- or purpose-specific seed so one PDA cannot sign for another\'s assets.',
  closing_accounts: 'Close accounts with Anchor close = or zero the data, set the closed discriminator and drain lamports.',
  sysvar_address_checking: 'Verify sysvar accounts by address (Sysvar<\'info, T> or a sysvar::*::ID check).',
  other: 'Review the flagged code and apply the fix described in the finding.',
};

const LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };
const SCORE = { critical: '9.5', high: '8.0', medium: '5.5', low: '2.0', info: '0.0' };

// Relative path inside the target for a ledger location path, or null when it cannot be placed.
export function resolveTargetPath(rawPath, { targetFiles = [], checkoutPrefix = '', targetDir = '' } = {}) {
  let p = String(rawPath || '').trim();
  if (!p) return null;
  p = p.replace(/^file:\/\//, '').replace(/\\/g, '/');
  if (targetDir && p.startsWith(targetDir.replace(/\\/g, '/') + '/')) p = p.slice(targetDir.length + 1);
  const idx = checkoutPrefix ? p.indexOf(checkoutPrefix) : -1;
  if (idx >= 0) p = p.slice(idx + checkoutPrefix.length);
  p = p.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!targetFiles.length || targetFiles.includes(p)) return p;
  const suffix = targetFiles.filter((f) => f.endsWith('/' + p));
  if (suffix.length === 1) return suffix[0];
  const base = p.split('/').pop();
  const byName = targetFiles.filter((f) => f.split('/').pop() === base);
  if (byName.length === 1) return byName[0];
  return null;
}

const SOURCE_EXT = { ethereum: /\.(sol|vy)$/i, solana: /\.rs$/i };

export function findingsToSarif(findings, { chain, costUsd = 0, targetFiles = [], checkoutPrefix = '', targetDir = '', invocation = {}, automationId } = {}) {
  const sources = targetFiles.filter((f) => SOURCE_EXT[chain].test(f));
  const rules = new Map();
  const results = [];
  const seen = new Map();
  for (const f of findings) {
    const category = categorize(f, chain);
    const loc = f.location || {};
    let rawPath = loc.path || '';
    let startLine = Number.isInteger(loc.startLine) ? loc.startLine : null;
    let endLine = Number.isInteger(loc.endLine) ? loc.endLine : null;
    const inline = /^(.*?):(\d+)(?:[-:](\d+))?$/.exec(rawPath);
    if (inline && !existsAmong(rawPath, targetFiles)) {
      rawPath = inline[1];
      if (!startLine) startLine = Number(inline[2]);
      if (!endLine && inline[3]) endLine = Number(inline[3]);
    }
    let uri = resolveTargetPath(rawPath, { targetFiles, checkoutPrefix, targetDir });
    if (!uri && sources.length === 1) uri = sources[0];
    if (!uri) { process.stderr.write(`[bench] skipped ${f.id}: location ${JSON.stringify(loc.path || null)} is not a file in the target\n`); continue; }
    if (!startLine) startLine = 1;
    if (!endLine || endLine < startLine) endLine = startLine;
    const severity = LEVEL[f.severity] ? f.severity : 'medium';
    const description = String(f.description || '');
    const exploitScenario = section(description, 'exploit(?:ation)?[ -]scenario|attack scenario|exploit') || description.split(/\n\s*\n/)[0] || String(f.title || '');
    const remediation = section(description, 'remediation|recommendation|recommended fix|suggested fix|fix|mitigation') || DEFAULT_REMEDIATION[category];
    const ruleId = (f.source && f.source.ruleId) || category;
    const key = `${category}|${uri}|${startLine}`;
    const prior = seen.get(key);
    const rank = ['info', 'low', 'medium', 'high', 'critical'];
    if (prior !== undefined) {
      if (rank.indexOf(severity) > rank.indexOf(results[prior].properties.severity)) results.splice(prior, 1, null);
      else continue;
    }
    if (!rules.has(ruleId)) {
      rules.set(ruleId, { id: ruleId, name: ruleId, shortDescription: { text: String(f.title || ruleId).replace(/^\s*\[[^\]]+\]\s*/, '').slice(0, 300) || ruleId }, properties: { category, tags: ['security', 'smart-contract', chain] } });
    }
    seen.set(key, results.length);
    results.push({
      ruleId,
      level: LEVEL[severity],
      kind: 'fail',
      message: { text: String(f.title || ruleId).replace(/^\s*\[[^\]]+\]\s*/, '') + (description ? `\n\n${description}` : '') },
      locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine, endLine } } }],
      ...(f.fingerprint ? { fingerprints: { 'maxwell/v1': f.fingerprint } } : {}),
      properties: {
        category, severity, exploitScenario, remediation, 'security-severity': SCORE[severity],
        ...(f.id ? { 'maxwell/findingId': f.id } : {}),
        ...(f.confidence ? { confidence: f.confidence } : {}),
        ...(Array.isArray(f.controlIds) && f.controlIds.length ? { 'maxwell/controlIds': f.controlIds } : {}),
      },
    });
  }
  const ruleList = [...rules.values()];
  const indexOf = new Map(ruleList.map((r, i) => [r.id, i]));
  const finalResults = results.filter(Boolean).map((r) => ({ ...r, ruleIndex: indexOf.get(r.ruleId) }));
  return {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: { driver: { ...DRIVER, semanticVersion: DRIVER.version, rules: ruleList } },
      ...(automationId ? { automationDetails: { id: automationId } } : {}),
      invocations: [{ executionSuccessful: invocation.executionSuccessful !== false, ...(invocation.startTimeUtc ? { startTimeUtc: invocation.startTimeUtc } : {}), ...(invocation.endTimeUtc ? { endTimeUtc: invocation.endTimeUtc } : {}), ...(invocation.reason ? { exitCodeDescription: String(invocation.reason).slice(0, 500) } : {}) }],
      results: finalResults,
      properties: { costUsd: Number.isFinite(costUsd) ? costUsd : 0, chain, taxonomy: TAXONOMY[chain], ...(invocation.outcome ? { outcome: invocation.outcome } : {}) },
    }],
  };
}

function existsAmong(p, files) { return files.includes(String(p).replace(/^(\.\/)+/, '')); }

// ---------------------------------------------------------------------------------------------------------------
// Workspace and seeding
// ---------------------------------------------------------------------------------------------------------------
const SKIP_DIRS = new Set(['node_modules', '.git']);

// Copies the workspace without node_modules, .git, other companies, applications, worktrees or session exports.
export function createWorkspace(root = WORKSPACE, base = tmpdir()) {
  const ws = mkdtempSync(join(base, 'maxwell-bench-'));
  const skip = (rel) => {
    const parts = rel.split(sep);
    if (SKIP_DIRS.has(parts[0])) return true;
    if ((parts[0] === 'company-profile' || parts[0] === 'applications') && parts.length > 1) return true;
    if (rel.startsWith(join('kpis', 'data', 'raw', 'sessions') + sep)) return true;
    if (rel.startsWith(join('.claude', 'worktrees'))) return true;
    return false;
  };
  for (const entry of readdirSync(root)) {
    if (SKIP_DIRS.has(entry)) continue;
    cpSync(join(root, entry), join(ws, entry), { recursive: true, verbatimSymlinks: true, filter: (src) => !skip(relative(root, src)) });
  }
  for (const d of ['company-profile', 'applications', join('kpis', 'data', 'raw', 'sessions', 'claude-code')]) mkdirSync(join(ws, d), { recursive: true });
  if (existsSync(join(root, 'node_modules'))) symlinkSync(join(root, 'node_modules'), join(ws, 'node_modules'), 'dir');
  spawnSync('git', ['init', '-q'], { cwd: ws });
  return ws;
}

// Files under dir, relative, POSIX separators, skipping VCS and dependency folders.
export function listFiles(dir, prefix = '') {
  const out = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

export function contentCommit(dir) {
  const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (head.status === 0 && /^[a-f0-9]{40}$/.test(head.stdout.trim()) && resolve(spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout.trim() || '/') === resolve(dir)) return head.stdout.trim();
  const h = createHash('sha1');
  for (const f of listFiles(dir)) { h.update(f + '\0'); h.update(readFileSync(join(dir, f))); h.update('\0'); }
  return h.digest('hex');
}

function buildSystemFor(chain, files) {
  if (chain === 'solana') return files.some((f) => /(^|\/)Cargo\.toml$/.test(f)) ? 'cargo' : 'none';
  if (files.includes('package.json')) return 'npm';
  if (files.some((f) => /(^|\/)foundry\.toml$/.test(f))) return 'other';
  return 'none';
}

// Writes the throwaway company profile and the application with one repository whose checkout is a copy of target.
export function seedCompany(ws, { target, chain, companyId = BENCH_COMPANY, appId = BENCH_APP, repoId = BENCH_REPO, now = nowIso(), runId } = {}) {
  const provenance = { harness: 'script', generatedAt: now, ...(runId ? { runId } : {}), workflow: 'seed-company', agent: 'smart-contract-bench' };
  const c = join(ws, 'company-profile', companyId);
  const a = join(ws, 'applications', appId);
  const json = (path, doc) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(doc, null, 2) + '\n'); };
  const written = [];
  const put = (path, doc) => { json(path, doc); written.push(relative(ws, path)); };

  put(join(c, 'details.json'), {
    schemaVersion: '1', kind: 'maxwell.company.details', companyId,
    legalName: 'Smart-Contract Benchmark Target',
    description: 'Throwaway company created by the audit-smart-contracts benchmark adapter for one isolated audit run',
    jurisdictions: [{ country: 'IN', primary: true }],
    entityTypes: ['fintech-unregulated'],
    regulatoryRegistrations: [],
    frameworksInScope: ['cert-in-directions-2022', 'nist-csf-2.0', 'nist-ssdf-800-218', 'owasp-asvs-5.0'],
    contacts: [{ role: 'ciso', name: 'Benchmark Owner', email: 'security@example.com' }],
    socModel: 'none',
    provenance,
  });
  const policySchema = JSON.parse(readFileSync(join(ws, '.claude/schemas/v1/company/sdlc-policy.schema.json'), 'utf8'));
  put(join(c, 'sdlc', 'policy.json'), { ...policySchema.examples[0], companyId, provenance });
  put(join(c, 'change_management', 'master.json'), { schemaVersion: '1', kind: 'maxwell.cm.master', companyId, updatedAt: now, counters: { open: 0, closed: 0, cancelled: 0, overdue: 0 }, initiatives: [], provenance });
  put(join(c, 'suggestions', 'master.json'), { schemaVersion: '1', kind: 'maxwell.sug.master', companyId, updatedAt: now, suggestions: [], provenance });
  mkdirSync(join(c, 'soc', 'versions'), { recursive: true });
  writeFileSync(join(c, 'soc', 'main.jsonl'), '');
  written.push(relative(ws, join(c, 'soc', 'main.jsonl')));
  for (const d of ['soc/versions', 'vendors', 'change_management/initiatives', 'suggestions/suggestions']) { mkdirSync(join(c, d), { recursive: true }); writeFileSync(join(c, d, '.gitkeep'), ''); }
  const summary = ['---', 'schemaVersion: "1"', 'kind: maxwell.company.summary', `companyId: ${companyId}`, 'title: Smart-contract benchmark summary', 'version: "1.0.0"', 'sections: [overview]', 'provenance:', '  harness: script', `  generatedAt: "${now}"`, ...(runId ? [`  runId: "${runId}"`] : []), '  workflow: seed-company', '  agent: smart-contract-bench', `  inputsHash: "${createHash('sha256').update(`${companyId}|${appId}|${repoId}|${chain}`).digest('hex')}"`, '---', `# ${companyId} summary`, '', '## overview', `Throwaway company for one audit-smart-contracts benchmark run over application \`${appId}\`.`, ''].join('\n');
  writeFileSync(join(c, 'summary.md'), summary);
  written.push(relative(ws, join(c, 'summary.md')));

  const checkout = join(a, 'repos', repoId);
  mkdirSync(checkout, { recursive: true });
  cpSync(target, checkout, { recursive: true, filter: (src) => !/(^|[\\/])\.git$/.test(src) });
  const files = listFiles(checkout);
  const languages = chain === 'solana' ? ['rust'] : ['solidity'];
  if (files.some((f) => /\.(ts|js)$/.test(f))) languages.push(files.some((f) => f.endsWith('.ts')) ? 'typescript' : 'javascript');
  put(join(a, 'repos', `${repoId}.json`), {
    schemaVersion: '1', kind: 'maxwell.app.repo', appId, repoId,
    url: `https://example.com/benchmark/${repoId}.git`, host: 'other', visibility: 'private', defaultBranch: 'main',
    pinnedCommit: contentCommit(target), lastFetchedAt: now, languages,
    buildSystem: buildSystemFor(chain, files), ciSystem: 'none',
    containsIac: false, containsHelmChart: false, containsAgentCode: false, codeownersPresent: false,
    localCheckout: `applications/${appId}/repos/${repoId}`,
    provenance,
  });
  writeFileSync(join(a, 'README.md'), `# ${appId}\n\nThrowaway ${chain === 'solana' ? 'Solana program' : 'EVM contract'} application seeded by the audit-smart-contracts benchmark adapter. Repository \`${repoId}\` is a copy of the audited source tree.\n`);
  written.push(relative(ws, join(a, 'README.md')));
  return { companyId, appId, repoId, checkout, files, written };
}

export function configureExecutor(ws, companyId) {
  const env = { ...process.env };
  delete env.MAXWELL_EXECUTOR_FILE;
  const r = spawnSync(process.execPath, ['.claude/scripts/sandbox/connect.mjs', 'set', '--company', companyId, '--static', 'docker', '--runtime', 'none', '--network', 'none'], { cwd: ws, env, input: '', encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`connect.mjs set exited ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(0, 500)}`);
  return JSON.parse(r.stdout);
}

// ---------------------------------------------------------------------------------------------------------------
// Running the workflow
// ---------------------------------------------------------------------------------------------------------------
function runWorkflow(ws, { companyId, appId, budgetUsd, model, harness, timeoutMs, resultFile, runId }) {
  const args = ['.claude/scripts/run-headless.mjs', '--workflow', WORKFLOW, '--company', companyId, '--app', appId, '--run-id', runId, '--result-file', resultFile, '--limit-waits', '0'];
  if (budgetUsd) args.push('--budget-usd', String(budgetUsd));
  if (model) args.push('--model', model);
  if (harness) args.push('--harness', harness);
  // claude -p stops waiting for a background workflow after this much idle time and drops its result; wait as long
  // as the run itself may last, the timeout below is what ends it.
  const env = { ...process.env, MAXWELL_RUN_ID: runId, MAXWELL_EVAL: '1', CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(timeoutMs + 60000) };
  delete env.MAXWELL_EXECUTOR_FILE;
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: ws, env, detached: true, stdio: ['ignore', process.stderr, process.stderr] });
    let timedOut = false;
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 10000).unref(); }, timeoutMs);
    const onSignal = () => { kill('SIGTERM'); };
    process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
    child.on('close', (code) => {
      clearTimeout(timer);
      process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
      let result = null;
      try { result = JSON.parse(readFileSync(resultFile, 'utf8')); } catch { /* no result file */ }
      done({ code, timedOut, result });
    });
  });
}

// Total spend: the harness-reported cost, else the cost of the run's ingested session summaries.
function costOf(ws, result) {
  if (result && typeof result.reportedCostUsd === 'number') return result.reportedCostUsd;
  let total = 0;
  const dir = join(ws, 'kpis', 'data', 'raw', 'sessions', 'claude-code');
  if (!existsSync(dir)) return 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.summary.json')) continue;
    try {
      const s = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      const c = s.costUsd && (typeof s.costUsd.reported === 'number' && s.costUsd.reported > 0 ? s.costUsd.reported : s.costUsd.computed);
      if (typeof c === 'number') total += c;
    } catch { /* skip */ }
  }
  return total;
}

// Skip reasons audit-smart-contracts returns when it stopped before analysing any code. Other skip reasons ("No
// candidate findings produced", "No candidate survived refutation") are real results: the code was analysed.
const STOPPED_BEFORE_ANALYSIS = /^(toolchain or sandbox executor unavailable|scout did not return a repository list|no in-scope repositories)/i;
// Fallback when the workflow's return value is unknown: the plan-only observation the Toolchain phase writes.
const PLAN_ONLY_OBSERVATION = /audit could not run|toolchain or sandbox executor (?:is )?unavailable/i;

// Why the run did not audit the code to the end, or null when it did. An empty result from such a run says nothing
// about the code, so the caller must not turn it into a SARIF log. The decision rests on the workflow's structured
// return value (run-headless workflowResult) and the ledger, never on the session's closing prose, which routinely
// says "could not run" about one analyser or quotes finding titles.
export function incompleteReason(run, ledgerText = '') {
  if (!run) return 'the run did not start';
  if (run.timedOut) return `stopped after the time limit (${run.timeoutMinutes} minutes) before the workflow finished`;
  const r = run.result;
  if (!r) return `run-headless exited ${run.code} without a result`;
  if (r.outcome !== 'success') return `${r.outcome}: ${r.outcomeReason || 'the run did not complete'}`;
  const w = r.workflowRun;
  if (w && !(w.launched && w.status === 'completed' && (w.failedAgents || 0) === 0)) {
    return `the workflow did not complete (launched=${w.launched}, status=${w.status === null || w.status === undefined ? 'still running in the background' : w.status}, failedAgents=${w.failedAgents})`;
  }
  const wr = r.workflowResult;
  if (wr && typeof wr === 'object') {
    const stop = (Array.isArray(wr.skipped) ? wr.skipped : []).map((s) => String((s && s.reason) || '')).find((t) => STOPPED_BEFORE_ANALYSIS.test(t));
    return stop ? `plan-only run, nothing was analysed: ${stop.slice(0, 300)}` : null;
  }
  const records = [];
  for (const line of String(ledgerText || '').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* skip */ }
  }
  if (records.some((rec) => rec && rec.kind === 'finding')) return null;
  const obs = records.find((rec) => rec && rec.kind === 'observation' && PLAN_ONLY_OBSERVATION.test(`${rec.title || ''} ${rec.description || ''}`));
  return obs ? `plan-only run, nothing was analysed: ${String(obs.title || obs.description).slice(0, 300)}` : null;
}

function parseCli(argv) {
  const out = { keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => { i += 1; return argv[i]; };
    if (a === '--target') out.target = val();
    else if (a === '--chain') out.chain = val();
    else if (a === '--out') out.out = val();
    else if (a === '--model') out.model = val();
    else if (a === '--budget-usd') out.budgetUsd = val();
    else if (a === '--timeout-minutes') out.timeoutMinutes = val();
    else if (a === '--keep') out.keep = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.target || !isAbsolute(out.target) || !existsSync(out.target) || !statSync(out.target).isDirectory()) throw new Error('--target must be an existing absolute directory');
  if (!TAXONOMY[out.chain]) throw new Error('--chain must be ethereum or solana');
  if (!out.out) throw new Error('--out is required');
  return out;
}

async function main() {
  let cli;
  try { cli = parseCli(process.argv.slice(2)); } catch (e) {
    console.error(`${e.message}\nusage: bench.mjs --target <absolute dir> --chain ethereum|solana --out <file> [--model m] [--budget-usd n] [--timeout-minutes n] [--keep]`);
    process.exit(2);
  }
  const target = resolve(cli.target);
  const out = resolve(cli.out);
  const budget = cli.budgetUsd || process.env.MAXWELL_EVAL_BUDGET_USD || '';
  if (budget && !(Number(budget) > 0)) { console.error('budget must be a positive number of USD'); process.exit(2); }
  const timeoutMs = Math.max(1, Number(cli.timeoutMinutes || process.env.MAXWELL_EVAL_TIMEOUT_MINUTES || 19)) * 60000;
  const runId = process.env.MAXWELL_RUN_ID && /^run_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(process.env.MAXWELL_RUN_ID) ? process.env.MAXWELL_RUN_ID : `run_${ulid()}`;
  const harness = process.env.MAXWELL_EVAL_HARNESS || '';
  if (harness && !['claude-code', 'opencode'].includes(harness)) { console.error('MAXWELL_EVAL_HARNESS must be claude-code or opencode'); process.exit(2); }
  const startTimeUtc = nowIso();
  const targetFiles = listFiles(target);
  const writeOut = (sarif) => { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(sarif, null, 2) + '\n'); };
  let ws = null; let scratch = null;
  try {
    ws = createWorkspace();
    scratch = mkdtempSync(join(tmpdir(), 'maxwell-bench-result-'));
    const seeded = seedCompany(ws, { target, chain: cli.chain, runId });
    configureExecutor(ws, seeded.companyId);
    process.stderr.write(`[bench] workspace ${ws}; company ${seeded.companyId}; ${targetFiles.length} target files; budget ${budget || 'none'} USD\n`);
    const run = await runWorkflow(ws, { companyId: seeded.companyId, appId: seeded.appId, budgetUsd: budget, model: cli.model || process.env.MAXWELL_EVAL_MODEL || '', harness, timeoutMs, resultFile: join(scratch, 'result.json'), runId });
    run.timeoutMinutes = timeoutMs / 60000;
    const ledgerFile = join(ws, 'company-profile', seeded.companyId, 'soc', 'main.jsonl');
    const ledgerText = existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : '';
    const why = incompleteReason(run, ledgerText);
    if (why) {
      rmSync(out, { force: true });
      process.stderr.write(`[bench] incomplete run (cost ${costOf(ws, run.result)} USD): ${why}\n`);
      return 1;
    }
    const findings = ledgerFindings(ledgerText);
    const outcome = 'success';
    const reason = null;
    const sarif = findingsToSarif(findings, {
      chain: cli.chain, costUsd: costOf(ws, run.result), targetFiles, targetDir: target,
      checkoutPrefix: `applications/${seeded.appId}/repos/${seeded.repoId}/`,
      automationId: `maxwell/${WORKFLOW}/${seeded.companyId}/${seeded.appId}/${seeded.repoId}`,
      invocation: { executionSuccessful: outcome === 'success', startTimeUtc, endTimeUtc: nowIso(), outcome, reason },
    });
    writeOut(sarif);
    process.stderr.write(`[bench] ${outcome}: ${findings.length} ledger findings -> ${sarif.runs[0].results.length} SARIF results, cost ${sarif.runs[0].properties.costUsd} USD -> ${out}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`[bench] setup failed: ${e.message}\n`);
    try { rmSync(out, { force: true }); } catch { /* nothing to remove */ }
    return 1;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    if (ws && !cli.keep) rmSync(ws, { recursive: true, force: true });
    else if (ws) process.stderr.write(`[bench] kept ${ws}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
