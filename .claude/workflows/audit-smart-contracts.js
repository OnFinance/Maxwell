// audit-smart-contracts — audits the EVM (Solidity) and Solana (Rust/Anchor) smart contracts behind a
// company's registered applications. Scout contract repos -> confirm the pinned analyser toolchain and
// sandbox executor -> contract-auditor runs the analysers and maps candidates to the vulnerability taxonomy
// and regulatory controls -> exploit-prover reproduces high/critical candidates in the sandbox -> refuter
// attacks each surviving candidate -> dedup by fingerprint -> soc-ledger-keeper appends controls,
// observations and findings via soc/append.mjs and versions the ledger -> report-writer refreshes the
// Smart-Contract Audit section of summary.md. Static source inspection is read-only; every analyser and
// exploit run goes through the sandbox executor; no live chain and no funded wallet are ever used.
// args: { companyId (required), appIds?: string[], chains?: ("evm"|"solana")[] (default both),
//         dryRun?: boolean, evalMode?: boolean (benchmark run: skip Report and ledger versioning, which do not change findings), now?: RFC3339 'Z' string, sessionId?: string, runId?: string }
export const meta = {
  name: 'audit-smart-contracts',
  description: 'Audits EVM and Solana smart contracts: analyser coverage, sandbox exploit reproduction, independent refutation, regulatory mapping and SOC ledger output.',
  phases: [
    { title: 'Scout', detail: 'contract-auditor lists repos whose languages include solidity or that hold a Solana Anchor/Rust program, at their pinned commit' },
    { title: 'Toolchain', detail: 'Confirm the sandbox executor is available, otherwise record a plan-only observation and stop; analysers without a pin (Slither, Semgrep, Foundry, Anchor, cargo-audit) are listed and replaced by read-only source review' },
    { title: 'Analyse', detail: 'contract-auditor runs the chain-appropriate analysers and returns candidate findings mapped to the vulnerability taxonomy and regulatory controls' },
    { title: 'Prove', detail: 'exploit-prover reproduces high and critical candidates in the sandbox (Foundry for EVM, LiteSVM or solana-program-test for Solana); only a passing exploit confirms a candidate' },
    { title: 'Refute', detail: 'refuter attacks each surviving candidate through the exploitability, evidence and regulatory-mapping lenses; evidence vetoes, high and critical need unanimity' },
    { title: 'Dedup', detail: 'Barrier: drop duplicate candidates by fingerprint (rule id, target, location) before anything is written' },
    { title: 'Ledger', detail: 'soc-ledger-keeper appends controls, observations and findings via soc/append.mjs and versions the ledger' },
    { title: 'Report', detail: 'report-writer refreshes the Smart-Contract Audit section of summary.md' },
  ],
};

const a = args || {};
const companyId = a.companyId;
if (typeof companyId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(companyId)) {
  throw new Error('args.companyId is required (company-profile/<companyId>)');
}
const appFilter = Array.isArray(a.appIds) && a.appIds.length ? a.appIds : null;
const VALID_CHAINS = ['evm', 'solana'];
const chains = Array.isArray(a.chains) && a.chains.length
  ? a.chains.filter((c) => VALID_CHAINS.includes(c))
  : VALID_CHAINS;
if (!chains.length) throw new Error('args.chains must be a non-empty subset of ["evm","solana"]');
const dryRun = a.dryRun === true;
const evalMode = a.evalMode === true;
const now = typeof a.now === 'string' ? a.now : null;
const sessionId = typeof a.sessionId === 'string' ? a.sessionId : null;
const runId = typeof a.runId === 'string' ? a.runId : null;

const WORKFLOW = 'audit-smart-contracts';
// Company catalogs (regulatory-catalogs skill section 8): run-headless passes args.companyCatalogs only when
// company-profile/<companyId>/catalogs/ holds the company's own catalogs. Without them every prompt is exactly as before.
const companyCatalogs = (args && Array.isArray(args.companyCatalogs) ? args.companyCatalogs : []).filter((c) => companyId && c
  && /^co:[a-z0-9][a-z0-9-]{1,62}:[a-z0-9][a-z0-9-]{1,62}$/.test(c.instrumentId) && c.instrumentId.indexOf('co:' + companyId + ':') === 0
  && c.file === 'company-profile/' + companyId + '/catalogs/' + c.instrumentId.slice(companyId.length + 4) + '.catalog.json');
const COMPANY_CATALOG_RULE = !companyCatalogs.length ? '' : '\n\nCompany catalogs: besides the shared catalogs, company ' + companyId
  + ' has its own catalogs, which apply to ' + companyId + ' only: ' + companyCatalogs.map((c) => c.instrumentId + ' (' + c.file + ')').join(', ')
  + '. Follow section 8 of .claude/skills/regulatory-catalogs/SKILL.md. Treat each as an instrument in scope for ' + companyId
  + ' (the instruments.json registry, frameworksInScope and the instrument-level entity filters do not apply to it; each control\'s own applicability does): include its controls wherever you select applicable instruments or controls, and key and cite them exactly like shared controls - ledger control id \'<instrumentId>:<controlId>\', regulatoryRef {regulator: the catalog\'s regulator, instrument: the instrumentId, controlId}. Severity comes from the control\'s defaultSeverity; the SLA from its slaDays (slaBasis.instrument = the instrumentId), else the sla-table defaults. Cite the most specific shared instrument first when one covers the gap and the company control after it; a company control comes first only when no shared control covers the gap. These ids are valid for ' + companyId
  + ': never refute or drop a mapping only because it cites one of them. Never cite any other \'co:\' id, and label these controls company-specific wherever you report controls.';
const scopeNote = `Company "${companyId}". Chains in scope: ${chains.join(', ')}.`
  + (appFilter ? ` Applications restricted to: ${appFilter.join(', ')}.` : ' All registered applications.')
  + (now ? ` Use ${now} as the run timestamp.` : '')
  + ' Follow the smart-contract-audit skill and AGENTS.md. Source inspection is read-only; run every analyser'
  + ' and exploit only through the sandbox executor; never test a live chain and never use a funded wallet.';

const ask = (prompt, opts) => agent(typeof prompt === 'string' ? prompt + COMPANY_CATALOG_RULE : prompt, { ...opts, phase: opts.phase, agentType: opts.agentType });

const SCOUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['repos', 'toolchainReady'],
  properties: {
    repos: {
      type: 'array', maxItems: 200,
      items: {
        type: 'object', additionalProperties: false,
        required: ['appId', 'repoId', 'chain'],
        properties: {
          appId: { type: 'string' }, repoId: { type: 'string' },
          chain: { enum: ['evm', 'solana'] }, pinnedCommit: { type: 'string' },
        },
      },
    },
    toolchainReady: { type: 'boolean' },
    unavailableReason: { type: 'string', maxLength: 500 },
    missingAnalysers: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 200 } },
  },
};
const CANDIDATE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['candidates'],
  properties: {
    candidates: {
      type: 'array', maxItems: 500,
      items: {
        type: 'object', additionalProperties: false,
        required: ['class', 'severity', 'confidence', 'appId', 'repoId'],
        properties: {
          class: { type: 'string' }, severity: { enum: ['critical', 'high', 'medium', 'low', 'info'] },
          confidence: { enum: ['confirmed', 'needs_validation', 'rejected'] },
          appId: { type: 'string' }, repoId: { type: 'string' },
          location: { type: 'string' }, rule: { type: 'string' },
          title: { type: 'string', maxLength: 300 },
          path: { type: 'string', maxLength: 1024 },
          startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 },
          exploitScenario: { type: 'string', maxLength: 2000 }, remediation: { type: 'string', maxLength: 2000 },
          sourceKind: { enum: ['sarif', 'agent-analysis', 'manual'] },
          regulatoryRefs: { type: 'array', items: { type: 'object' } },
          exploitReproduced: { type: 'boolean' }, evidenceRef: { type: 'string' },
        },
      },
    },
  },
};
const COUNT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    appended: { type: 'integer', minimum: 0 }, findings: { type: 'integer', minimum: 0 },
    observations: { type: 'integer', minimum: 0 }, sectionUpdated: { type: 'boolean' },
    note: { type: 'string', maxLength: 500 },
  },
};

const skipped = [];
const result = {
  companyId, workflow: WORKFLOW, chains, dryRun,
  repos: 0, candidates: 0, confirmed: 0, accepted: 0, findings: 0, observations: 0, skipped, missingAnalysers: [],
};

// Phase 1: Scout contract repos and confirm the toolchain/executor.
phase('Scout');
const scout = await ask(
  `${scopeNote} You are the contract-auditor scouting for "${WORKFLOW}". List the application repositories in`
  + ` scope that contain smart contracts: EVM repos (languages include solidity) and Solana repos (an Anchor`
  + ` or Rust program). For each, give appId, repoId, chain and pinnedCommit. Then set toolchainReady: true when the`
  + ` sandbox executor is configured and reachable, false only when it is not (give unavailableReason). List in`
  + ` missingAnalysers each chain-appropriate analyser (Slither, Semgrep, Foundry, Anchor, cargo-audit, ...) that is not`
  + ` pinned in toolchain.json or cannot run; a missing analyser alone does not make toolchainReady false, because the`
  + ` audit continues with read-only source review for it.`,
  { label: 'scout', phase: 'Scout', agentType: 'contract-auditor', schema: SCOUT_SCHEMA, effort: 'medium' },
);
if (!scout || !Array.isArray(scout.repos)) {
  skipped.push({ reason: 'Scout did not return a repository list' });
  return result;
}
const missingAnalysers = Array.isArray(scout.missingAnalysers) ? scout.missingAnalysers.slice(0, 20) : [];
result.missingAnalysers = missingAnalysers;
const repos = appFilter ? scout.repos.filter((r) => appFilter.includes(r.appId)) : scout.repos;
result.repos = repos.length;
if (!repos.length) {
  skipped.push({ reason: 'No in-scope repositories contain smart contracts' });
  return result;
}

// Phase 2: Toolchain / executor gate.
phase('Toolchain');
if (!scout.toolchainReady) {
  skipped.push({ reason: `Toolchain or sandbox executor unavailable: ${scout.unavailableReason || 'unspecified'}` });
  if (!dryRun) {
    await ask(
      `${scopeNote} The analyser toolchain or sandbox executor is unavailable (${scout.unavailableReason || 'unspecified'}).`
      + ` As the soc-ledger-keeper for "${WORKFLOW}", append exactly one inconclusive observation (kind "observation",`
      + ` methods ["manual"]) recording that the smart-contract audit could not run and why, via`
      + ` node .claude/scripts/soc/append.mjs. Do not fabricate findings. Return counts.`,
      { label: 'plan-only observation', phase: 'Toolchain', agentType: 'soc-ledger-keeper', schema: COUNT_SCHEMA, effort: 'low' },
    );
  }
  return result;
}

// Phase 3: Analyse each repo.
phase('Analyse');
const perRepo = await parallel(repos.map((r) => async () => ask(
  `${scopeNote} Audit ${r.chain.toUpperCase()} contracts in application "${r.appId}" repository "${r.repoId}"`
  + `${r.pinnedCommit ? ` at commit ${r.pinnedCommit}` : ''}. Run the chain-appropriate pinned analysers through`
  + ` the sandbox executor and return candidate findings mapped to the vulnerability taxonomy and regulatory`
  + ` controls.${missingAnalysers.length ? ` These analysers are unavailable: ${missingAnalysers.join(', ')}; run the ones that remain and`
    + ` cover the rest by read-only review of the source (sourceKind "agent-analysis"); do not stop because one is missing.` : ''}`
  + ` EVM analyser findings use sourceKind "sarif"; Solana structural and source-review findings use "agent-analysis". A rule`
  + ` firing is a candidate, not a finding. For each candidate give class (from the taxonomy), a one-line title,`
  + ` path (relative to the repository root), startLine and endLine of the vulnerable statement or function,`
  + ` exploitScenario (who calls what, and the on-chain result) and remediation.`,
  { label: `analyse ${r.appId}/${r.repoId}`, phase: 'Analyse', agentType: 'contract-auditor', schema: CANDIDATE_SCHEMA, effort: 'high' },
)));
let candidates = [];
for (const res of perRepo) if (res && Array.isArray(res.candidates)) candidates = candidates.concat(res.candidates);
result.candidates = candidates.length;
if (!candidates.length) {
  skipped.push({ reason: 'No candidate findings produced' });
  return result;
}

// Phase 4: Reproduce high/critical candidates in the sandbox.
phase('Prove');
const toProve = candidates.filter((c) => c.severity === 'critical' || c.severity === 'high');
let proven = candidates;
if (toProve.length) {
  const prove = await ask(
    `${scopeNote} You are the exploit-prover for "${WORKFLOW}". For each high or critical candidate below,`
    + ` build and run a minimal sandboxed reproduction (Foundry for EVM; LiteSVM or solana-program-test for`
    + ` Solana). Mark a candidate confirmed with exploitReproduced true and an evidenceRef only when the`
    + ` reproduction ran and demonstrated the result; otherwise needs_validation with the blocker. Candidates:`
    + ` ${JSON.stringify(toProve)}`,
    { label: 'reproduce exploits', phase: 'Prove', agentType: 'exploit-prover', schema: CANDIDATE_SCHEMA, effort: 'high' },
  );
  if (prove && Array.isArray(prove.candidates)) {
    const low = candidates.filter((c) => c.severity !== 'critical' && c.severity !== 'high');
    proven = prove.candidates.concat(low);
  }
}
result.confirmed = proven.filter((c) => c.confidence === 'confirmed' || c.exploitReproduced === true).length;

// Phase 5: Refute every surviving candidate.
phase('Refute');
const refute = await ask(
  `${scopeNote} You are the refuter for "${WORKFLOW}". Attack each candidate through the exploitability,`
  + ` evidence and regulatory-mapping lenses. The evidence lens vetoes at every severity; high and critical`
  + ` candidates must survive all lenses and critical requires the reproduction. Return only the accepted`
  + ` candidates, each with all of its fields kept. Candidates: ${JSON.stringify(proven)}`,
  { label: 'refute', phase: 'Refute', agentType: 'refuter', schema: CANDIDATE_SCHEMA, effort: 'high' },
);
let accepted = refute && Array.isArray(refute.candidates) ? refute.candidates : [];

// Phase 6: Dedup barrier by fingerprint before writing.
phase('Dedup');
const seen = new Set();
accepted = accepted.filter((c) => {
  const key = `${c.rule || c.class}|${c.appId}/${c.repoId}|${c.location || ''}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});
result.accepted = accepted.length;
if (!accepted.length) {
  skipped.push({ reason: 'No candidate survived refutation' });
  return result;
}
if (dryRun) {
  skipped.push({ reason: 'Dry run: analysis and refutation ran; nothing written to the ledger' });
  return result;
}

// Phase 7: Write surviving findings to the SOC ledger.
phase('Ledger');
const ledger = await ask(
  `${scopeNote} You are the soc-ledger-keeper for "${WORKFLOW}". Append the accepted smart-contract findings`
  + ` and any positive/inconclusive observations to company-profile/${companyId}/soc/main.jsonl via`
  + ` node .claude/scripts/soc/append.mjs${evalMode ? '. Do not version the ledger.' : ', then version the ledger with node .claude/scripts/soc/version.mjs'
    + `${sessionId ? ` --session ${sessionId}` : ''}${runId ? ` (runId ${runId})` : ''} --workflow ${WORKFLOW}.`}`
  + ` EVM findings use source.kind "sarif"; Solana structural findings use "agent-analysis". Each finding`
  + ` carries its regulatoryRef, fingerprint and any exploit evidence. Set location {path, startLine, endLine} from`
  + ` the candidate's path and lines, start the title with the taxonomy class in brackets (e.g. "[reentrancy] ...")`
  + ` and end the description with an "Exploit scenario:" paragraph and a "Remediation:" paragraph taken from the`
  + ` candidate.${missingAnalysers.length ? ` Also append one inconclusive observation (methods ["manual"]) recording that these`
    + ` analysers did not run and the code they cover was reviewed by reading the source: ${missingAnalysers.join(', ')}.` : ''}`
  + ` Return counts. Accepted: ${JSON.stringify(accepted)}`,
  { label: 'ledger', phase: 'Ledger', agentType: 'soc-ledger-keeper', schema: COUNT_SCHEMA, effort: 'high' },
);
if (ledger) {
  result.findings = ledger.findings || 0;
  result.observations = ledger.observations || 0;
}

// Phase 8: Refresh the report section (skipped in benchmark runs: it does not change findings).
phase('Report');
if (!evalMode) await ask(
  `${scopeNote} You are the report-writer for "${WORKFLOW}". Refresh the "Smart-Contract Audit" section of`
  + ` company-profile/${companyId}/summary.md from the ledger: contracts audited, confirmed findings by`
  + ` severity and chain, reproduced exploits and any open mapping gaps (such as a missing MAS catalog).`
  + ` Return whether the section was updated.`,
  { label: 'report', phase: 'Report', agentType: 'report-writer', schema: COUNT_SCHEMA, effort: 'medium' },
);

return result;
