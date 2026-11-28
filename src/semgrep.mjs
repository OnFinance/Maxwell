// Optional Semgrep pre-analysis. Semgrep matches are hints for the specialist reviewers, never findings on their
// own. Everything here degrades to "no hints": a missing semgrep binary, missing git, no network, a bad rule or a
// timeout only adds a notification.
//
// Rules are pinned by commit:
//   - Solidity: Decurity/semgrep-smart-contracts, solidity/security/
//   - Solana (Rust): semgrep/semgrep-rules, rust/
// MAXWELL_SEMGREP_RULES_DIR points at a directory holding `<repo>@<sha>` checkouts (offline hosts pre-seed it);
// otherwise the checkout is cached under $XDG_CACHE_HOME (or ~/.cache)/maxwell-web3/semgrep-rules and fetched at
// the pinned commit on first use unless MAXWELL_SEMGREP_FETCH=0. MAXWELL_SEMGREP=0 disables Semgrep entirely.
// MAXWELL_SEMGREP_CONFIG adds extra comma-separated --config values (local rule files or directories).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RULE_SETS = Object.freeze({
  ethereum: Object.freeze([
    Object.freeze({
      repo: 'semgrep-smart-contracts',
      url: 'https://github.com/Decurity/semgrep-smart-contracts',
      commit: '2e878a89ac7bba1f8435e8a68e3ecb7700096cd5',
      dirs: Object.freeze(['solidity/security']),
    }),
  ]),
  solana: Object.freeze([
    Object.freeze({
      repo: 'semgrep-rules',
      url: 'https://github.com/semgrep/semgrep-rules',
      commit: 'a5ad1714f00c9f7fde980cab0ea1d6dc6d414fd2',
      dirs: Object.freeze(['rust']),
    }),
  ]),
});

/** Run a command; resolves (never rejects) to { code, stdout, stderr, error? }. */
export function run(cmd, args, { cwd, timeoutMs = 120_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: '', error: String(err?.message || err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: -1, stdout, stderr, error: 'timeout' });
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => finish({ code: -1, stdout, stderr, error: String(err?.message || err) }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

export function semgrepBin(env = process.env) {
  return env.MAXWELL_SEMGREP_BIN || 'semgrep';
}

export function rulesCacheDir(env = process.env) {
  if (env.MAXWELL_SEMGREP_RULES_DIR) return env.MAXWELL_SEMGREP_RULES_DIR;
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'maxwell-web3', 'semgrep-rules');
}

/** Rule files (*.yaml, *.yml) under the given directories, sorted. Rule-test fixtures (*.sol, *.rs) are skipped. */
export function listRuleFiles(dirs) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.ya?ml$/.test(e.name)) out.push(full);
    }
  };
  for (const d of dirs) walk(d);
  return out.sort();
}

/** Ensure the pinned checkout of one rule set exists; returns its directory or throws. */
export async function ensureRuleSet(set, { env = process.env } = {}) {
  const dir = path.join(rulesCacheDir(env), `${set.repo}@${set.commit}`);
  if (fs.existsSync(path.join(dir, '.maxwell-pinned'))) return dir;
  if (env.MAXWELL_SEMGREP_FETCH === '0') {
    throw new Error(`rules ${set.repo}@${set.commit.slice(0, 12)} not cached and fetching is disabled`);
  }
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const git = async (...args) => {
    const res = await run('git', ['-C', tmp, ...args], { timeoutMs: 120_000, env });
    if (res.code !== 0) throw new Error(`git ${args[0]} failed: ${res.error || res.stderr.trim().slice(0, 300)}`);
    return res.stdout.trim();
  };
  try {
    await git('init', '-q');
    await git('fetch', '-q', '--depth', '1', set.url, set.commit);
    await git('checkout', '-q', '--detach', 'FETCH_HEAD');
    const head = await git('rev-parse', 'HEAD');
    if (head !== set.commit) throw new Error(`fetched ${head}, expected pinned ${set.commit}`);
    fs.rmSync(path.join(tmp, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(tmp, '.maxwell-pinned'), `${set.url} ${set.commit}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return dir;
}

/** argv for one offline semgrep scan over explicit files. */
export function semgrepArgs(configs, targets) {
  const args = ['scan', '--json', '--metrics=off', '--disable-version-check', '--quiet', '--no-git-ignore', '--timeout', '30'];
  for (const c of configs) args.push('--config', c);
  args.push('--', ...targets);
  return args;
}

/**
 * Turn semgrep JSON into hints keyed by target-relative path: { [rel]: [{ line, endLine, label }] }.
 * `absToRel` maps a path semgrep reports back to a discovered file (undefined drops the result).
 */
export function parseSemgrep(stdout, absToRel) {
  let doc;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return { hints: {}, errors: ['unparseable semgrep output'] };
  }
  const hints = {};
  for (const r of Array.isArray(doc?.results) ? doc.results : []) {
    const rel = absToRel(r?.path);
    const line = Number(r?.start?.line);
    if (!rel || !Number.isInteger(line) || line < 1) continue;
    const end = Number(r?.end?.line);
    const endLine = Number.isInteger(end) && end >= line ? end : line;
    const id = String(r?.check_id || 'semgrep').split('.').pop();
    const msg = String(r?.extra?.message || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    (hints[rel] ??= []).push({ line, endLine, label: msg ? `semgrep ${id}: ${msg}` : `semgrep ${id}` });
  }
  for (const list of Object.values(hints)) list.sort((a, b) => a.line - b.line);
  const errors = (Array.isArray(doc?.errors) ? doc.errors : [])
    .map((e) => String(e?.message || e?.type || '').trim().slice(0, 200))
    .filter(Boolean);
  return { hints, errors };
}

/**
 * Run Semgrep over the discovered files when it is installed.
 * @returns {Promise<{ status: 'ran'|'unavailable'|'disabled'|'failed', hints: object, notes: string[],
 *   rules: string[], version?: string }>}
 */
export async function semgrepHints({ root, files, chain, env = process.env, timeoutMs = 300_000 }) {
  const notes = [];
  if (env.MAXWELL_SEMGREP === '0' || !files.length) return { status: 'disabled', hints: {}, notes, rules: [] };
  const bin = semgrepBin(env);
  const version = await run(bin, ['--version'], { timeoutMs: 30_000, env });
  if (version.code !== 0) return { status: 'unavailable', hints: {}, notes: ['semgrep not installed; skipped'], rules: [] };

  const configs = [];
  const rules = [];
  for (const set of RULE_SETS[chain] ?? []) {
    try {
      const dir = await ensureRuleSet(set, { env });
      configs.push(...listRuleFiles(set.dirs.map((d) => path.join(dir, d))));
      rules.push(`${set.url}@${set.commit}`);
    } catch (err) {
      notes.push(`semgrep rules ${set.repo}: ${err.message}`);
    }
  }
  const extra = String(env.MAXWELL_SEMGREP_CONFIG || '').split(',').map((s) => s.trim()).filter(Boolean);
  configs.push(...extra);
  rules.push(...extra);
  if (!configs.length) return { status: 'failed', hints: {}, notes, rules };

  const absByRel = new Map(files.map((f) => [path.resolve(root, f.path), f.path]));
  const absToRel = (p) => (typeof p === 'string' ? absByRel.get(path.resolve(root, p)) : undefined);
  const res = await run(bin, semgrepArgs(configs, [...absByRel.keys()]), { cwd: root, timeoutMs, env });
  if (res.error) return { status: 'failed', hints: {}, notes: [...notes, `semgrep: ${res.error}`], rules };
  const parsed = parseSemgrep(res.stdout, absToRel);
  if (!Object.keys(parsed.hints).length && res.code !== 0) {
    const why = parsed.errors[0] || res.stderr.trim().slice(0, 200) || `exit ${res.code}`;
    return { status: 'failed', hints: {}, notes: [...notes, `semgrep failed: ${why}`], rules };
  }
  if (parsed.errors.length) notes.push(`semgrep reported ${parsed.errors.length} error(s), e.g. ${parsed.errors[0]}`);
  return { status: 'ran', hints: parsed.hints, notes, rules, version: version.stdout.trim() };
}
