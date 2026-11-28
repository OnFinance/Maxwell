# Maxwell — operating instructions for agents

Maxwell is a self-hostable workspace agent for regulated financial-services companies. It runs headlessly on
Claude Code and OpenCode and executes cybersecurity and compliance workflows against a company's applications,
recording everything as schema-validated JSON in this workspace. Read this file fully before writing anything.

## 1. The layout is law
The only directories and files that may exist are those listed in `.claude/schemas/layout.json`. Never create
another folder, scratch file, notes file or README anywhere else. If you need somewhere to put something and no
rule matches, you are about to make a mistake: stop and use the closest sanctioned artefact (a `soc` observation,
a task's `evidence`, a `summary.md` section) instead.

```
Maxwell/
├── .agents/                              # generated OpenCode mirror of .claude/ (never edit by hand)
│   ├── agents/
│   ├── commands/
│   ├── hooks/
│   ├── schemas -> ../.claude/schemas
│   ├── scripts -> ../.claude/scripts
│   ├── skills/
│   └── workflows/
├── .claude/                              # canonical harness assets
│   ├── agents/
│   ├── commands/
│   ├── hooks/
│   ├── schemas/
│   ├── scripts/
│   ├── skills/
│   ├── workflows/
│   └── settings.json
├── .github/
│   └── workflows/
│       └── validate.yml
├── applications/
│   └── <app_id>/
│       ├── env/
│       │   └── <env_id>.json
│       ├── images/
│       │   ├── <image_id>.cdx.json       # CycloneDX SBOM
│       │   └── <image_id>.json
│       ├── repos/
│       │   ├── <repo_id>/                # gitignored checkout
│       │   └── <repo_id>.json
│       ├── README.md
│       └── credentials.json              # sops/age-encrypted references, never values
├── bin/
│   └── audit.mjs                         # headless smart-contract audit entrypoint (section 12)
├── company-profile/
│   └── <company_id>/
│       ├── catalogs/                     # optional: the company's own controls (co:<company_id>:<slug>)
│       │   └── <slug>.catalog.json
│       ├── change_management/
│       │   ├── initiatives/
│       │   │   └── <init_id>/
│       │   │       ├── tasks/
│       │   │       │   └── task_<n>.json
│       │   │       └── timeline.json
│       │   └── master.json
│       ├── sdlc/
│       │   ├── executor.json             # where scanners and runtime probes run
│       │   ├── metastore.json
│       │   └── policy.json
│       ├── soc/
│       │   ├── versions/
│       │   │   └── commit_<n>.diff
│       │   └── main.jsonl                # append-only state-of-controls ledger
│       ├── suggestions/
│       │   ├── suggestions/
│       │   │   └── <sug_id>/
│       │   │       └── <repo_id>/
│       │   │           └── <name>.diff
│       │   └── master.json
│       ├── vendors/
│       │   └── <vendor_id>.json
│       ├── context.json              # organization context tree built by refresh-ctx
│       ├── details.json
│       ├── regulators.json               # optional: the company's own regulators and sources
│       └── summary.md
├── cves/
│   ├── data/
│   │   └── <vuln_id>.json
│   └── search/
│       └── <q_id>.json
├── kpis/
│   ├── data/
│   │   ├── <kpi_id>/
│   │   │   └── series.jsonl
│   │   └── raw/
│   │       ├── pagerduty/
│   │       └── sessions/
│   │           ├── claude-code/
│   │           └── opencode/
│   ├── measurement/
│   │   ├── <kpi_id>.md
│   │   └── runs.jsonl
│   └── metrics.json
├── src/                                  # smart-contract auditor: deterministic code plus its prompt files
│   ├── agents/                           # specialist reviewer and refuter prompts (<chain>-reviewer.md, refuter.md)
│   ├── schemas/                          # JSON Schemas the nested claude -p runs must answer in
│   ├── skills/                           # per-chain vulnerability checklists (<chain>-checklist.md)
│   └── *.mjs
├── test/                                 # node --test suites and fixtures for bin/ and src/
├── .editorconfig
├── .gitignore
├── AGENTS.md
├── CLAUDE.md
├── LICENSE
├── README.md
├── opencode.json
├── package-lock.json
└── package.json
```

## 2. Every file is validated, every write is checked
- Schemas live in `.claude/schemas/v1/**.schema.json` (draft 2020-12). `layout.json` maps each path to its schema.
- After writing or editing any JSON, JSONL or frontmatter file run `npm run validate:data -- <path>`; before you
  finish a task run `npm run validate`. A non-zero exit means your output is wrong, not the schema.
- Do not invent keys. If the schema lacks a field you need, record the need as an observation with
  `kind: "observation"` and `methods: ["manual"]` in the soc ledger and continue without the field.
- Do not edit schemas during workflows. Schema changes are a separate human-reviewed change (`MAXWELL_SCHEMA_EDIT=1`).
- Shared definitions (`common.schema.json`): `schemaVersion` is always `"1"`; every document has a `kind` const
  and a `provenance` block; ids are slugs for human-named things (`companyId`, `appId`, `vendorId`, `repoId`,
  `imageId`, `envId`, `kpiId`) and prefixed ULIDs for generated things (`init_`, `sug_`, `fnd_`, `obs_`, `rsk_`,
  `inc_`, `q_`, `run_`); tasks are `task_<n>`; timestamps are RFC 3339 UTC with a trailing `Z`.
- Closed vocabularies: regulators, instruments, workflows, entity types and statuses live in
  `.claude/schemas/vocab/`. Severity is `critical|high|medium|low|info`.

## 3. Writing to the state-of-controls ledger (`soc/main.jsonl`)
The ledger is append-only. One JSON object per line, `kind` in `control|observation|finding|risk|incident`.
Never rewrite or delete lines; supersede by appending a new record that references the old id. Use the helper
`node .claude/scripts/soc/append.mjs <company_id> <record.json | records.jsonl>` which validates and appends
atomically (a JSONL batch all-or-nothing), and
`node .claude/scripts/soc/version.mjs <company_id>` at the end of a refresh workflow to write
`versions/commit_<n>.diff`. Findings carry a stable `fingerprint` so re-runs update rather than duplicate.

## 4. Provenance and KPIs
Set `provenance.harness`, `sessionId`, `runId` (from `MAXWELL_RUN_ID`), `workflow` and `agent` on everything you
generate. Session transcripts are ingested into `kpis/data/raw/sessions/` by hooks; the cost of audit, change
management, suggestion acceptance and incident KPIs are computed from those files and from the ledger, so
missing provenance silently corrupts KPIs.

## 5. Secrets
`applications/<app_id>/credentials.json` is sops/age encrypted and contains references (env var names, vault
paths, 1Password items), never values. Never write a secret value into any file in this workspace, never print
decrypted credentials into a transcript, and never commit `*.dec.json`. Hooks block secret-shaped strings.

## 6. Regulator-first
Every finding, risk and initiative must cite at least one `regulatoryRef` from the vocab. Prefer the most
specific Indian instrument that applies to the company's `entityTypes` (SEBI CSCRF, RBI Directions 2026, IRDAI
2023, CERT-In 2022, DPDP Rules 2025) and add global mappings second. Severity and SLA due dates come from
`.claude/skills/regulatory-catalogs/references/sla-table.json`, not from intuition.
A company may also have its own catalogs (an internal policy, a customer contract's security schedule, a sector
circular the shared catalogs lack) under `company-profile/<company_id>/catalogs/`, with ids `co:<company_id>:<slug>`.
They apply to that company only and are cited exactly like shared controls (regulatory-catalogs skill section 8);
never cite one company's `co:` ids in another company's files or in shared files. Add one with
`node .claude/scripts/catalogs/add-company-catalog.mjs <spec.json | -> [--dry-run] [--force]` (`/add-company-catalog`
in chat), never by hand. When you start a workflow from chat for a company that has them, pass
`node .claude/scripts/catalogs/company.mjs args <company_id>` as `companyCatalogs` in the args; headless runs do this
themselves.

## 7. Workflows, agents, skills
- The 26 workflows are `.claude/workflows/<name>.js`; invoke them as `/<name> <company_id> [flags]`. They fan out
  to the specialist subagents in `.claude/agents/` and rely on the skills in `.claude/skills/`.
- Runtime probes (`runtime-probe-*`) are read-only against target systems, obey
  `.claude/skills/runtime-probe-rules-of-engagement`, and honour `--dry-run` by planning and requesting evidence
  instead of executing.
- Reports are written to `summary.md` sections and `soc` observations, never to new files.
- Utility commands: `/validate`, `/kpis`, `/seed-company`, `/status`, `/connect-sandbox`, `/config`, `/add-company-catalog`.
- Add an application with `node .claude/scripts/apps/add.mjs <spec.json | -> [--checkout] [--dry-run]` (appId, repos
  with url and full pinnedCommit, age `sopsRecipients`); it validates before writing and never overwrites an existing
  application without `--force`. Never write `applications/<app_id>/` files for a new application by hand. Run
  `/refresh-apps` before any probe: probes pick targets from repository facts the writer cannot fully know.
- `/refresh-ctx` builds `company-profile/<c>/context.json` (business units, licences, obligations, questionnaires,
  processes, offerings, segments, platforms). Questions no source could answer stay `open`; when a human is chatting,
  ask them and record each answer with `node .claude/scripts/ctx/answer.mjs <c> <question_id>` (answer on stdin).
  Never answer an open question yourself.
- Plain-language requests ("check mcp-gateway's infrastructure code", "who are our critical vendors?") map to the
  workflow whose purpose matches; the README "Use cases to try" list gives common phrasings. Before starting, tell
  the user which workflow you will run and its scope (company, applications, environments, dry run); ask only when the
  company or a production environment is ambiguous. Invoke the workflow itself rather than doing its work by hand.

## 8. Finishing a task
1. `npm run validate` is green. 2. Every generated record has provenance. 3. The ledger, master indexes and
timelines agree with each other. 4. You did not create any file outside the layout. Report what changed by path.

## 9. Running headless
- Claude Code: `node .claude/scripts/run-headless.mjs --workflow <name> --company <company_id> [--app <id>] [--env <id>] [--dry-run]`.
  Default model is Opus (`--model opus`). If another model is requested and it hits a usage limit (HTTP 429), the
  runner retries the whole invocation on `--fallback-model` (default `opus`). Every session is ingested for KPIs.
  A run succeeds only when the workflow itself completed with no failed agent. Otherwise the JSON result says why in
  `outcomeReason`, `workflowRun` gives `{name, launched, status, failedAgents}`, and `outcome` is `max-budget` when
  the `--budget-usd` cap was reached (also while the workflow ran in the background), `max-turns`, or `error`.
  The JSON result also lists what the run did: `files` (workspace files it changed; session KPI files apart in
  `sessionFiles`), `ledger` (records appended to the company's `soc/main.jsonl`: count, by kind, ids; or
  `{rewritten: true}` when the file was rewritten instead of appended to), `findings` (id, title, severity, status,
  fingerprint of each new finding record) and `validation` (`--validate` runs `npm run validate` afterwards).
  `--result-file <path>` also writes it to a file outside the workspace.
- Settings (models and the opus/sonnet/haiku aliases, the price table, the executor file, the sandbox credentials
  folder, the ComplianceOS login) can be shown and changed with `node .claude/scripts/config/config.mjs`
  (`keys`, `get`, `set`, `unset`; `/config` in chat). All of them are optional: with no host config file and none of
  their environment variables, Maxwell runs exactly as it always has. Each setting's environment variable wins over
  the host config file (`~/.config/maxwell/config.json` or `MAXWELL_CONFIG_FILE`), so a hosted run can supply all of
  them without writing anything; a hosted harness that must not let agents change settings sets
  `MAXWELL_CONFIG_READONLY=1`. Secret-bearing settings hold the name of an environment variable, never a value:
  never pass a secret to `config.mjs`, and never edit the host config file or `sdlc/executor.json` by hand.
- OpenCode: add `--harness opencode`. Default model `anthropic/claude-opus-5` (override with `--model` or
  `MAXWELL_OPENCODE_MODEL`). OpenCode authenticates from `ANTHROPIC_API_KEY` in the environment, so no interactive
  `opencode auth login` is needed on headless hosts. Keep the key in the host environment or a secret manager,
  never in this workspace.

## 10. Research sources
- Look up regulator material (RBI, SEBI, IRDAI, NHB, MCA, exchanges, depositories) in ComplianceOS first:
  `node .claude/scripts/cos/search.mjs search --query "<text>" [--regulator RBI] [--collection clause_content]`.
  Quote paragraph text only from the official document a hit links to. See skill `complianceos-search`.
- Use public WebSearch/WebFetch only when ComplianceOS has nothing relevant, fails (exit 3, 4 or 5), or does not
  cover the source (CERT-In, MeitY, DPDP, CVE databases, vendor portals), and say so in the evidence.
- If the helper exits 3 (not configured) and a human is chatting with you, ask them in chat for their ComplianceOS
  email and password and pipe them as JSON to `node .claude/scripts/cos/search.mjs set-credentials`; a user without
  an account can request a read-only one from team@onfinance.in. Never ask in headless runs, never write the login
  into this workspace, and never read `~/.config/maxwell/` or `~/.cache/maxwell/`.

## 11. Running scanners and probe commands
- Scanners run only through `node .claude/scripts/toolchain/scan.mjs` at the versions pinned in
  `.claude/skills/scanner-toolchain/references/toolchain.json` (exact version, sha256 per platform, image digest or
  hash-locked Python lock). Never call a scanner binary or install one another way. See skill `scanner-toolchain`.
- CloudFormation templates are verified with AWS's own tooling through `node .claude/scripts/toolchain/cfn-verify.mjs`
  (cfn-lint, cfn-guard with AWS's Guard rule sets, a local emulator on loopback, and read-only AWS calls with the
  company's AWS read-only access key, optional). It never changes a company's AWS resources or code. See skill `cfn-verification`.
- Runtime probe commands run only through `node .claude/scripts/sandbox/exec.mjs`, which enforces the rules of
  engagement and resolves credentials itself. Never call kubectl, aws, gcloud, az, docker, curl, openssl or ssh
  directly. See skill `sandbox-executors`.
- Where they run is `company-profile/<company_id>/sdlc/executor.json`, set only by `/connect-sandbox`. Exit 3 from
  either helper means no executor, a blocked environment or missing access: in an interactive session suggest
  `/connect-sandbox`; in a headless run review manually or write a plan-only observation, and record why.

## 12. Smart-contract auditor (`bin/audit.mjs`)
- `node bin/audit.mjs --target <dir|file> --chain ethereum|solana --out <file.sarif>` audits a Solidity tree or a
  Solana program (native or Anchor) and writes SARIF 2.1.0. It exits 0 whenever it could write the log, including
  when there are no findings or the model or tools failed (reasons go in `runs[0].invocations[0]
  .toolExecutionNotifications`); it exits 2 on bad arguments. It writes nothing inside this workspace and does not
  touch the soc ledger. Other workflows consume its SARIF output.
- Pipeline: `src/discover.mjs` picks in-scope sources (it skips dependencies, tests, mocks, build output and
  interface-only Solidity), `src/hints.mjs` and the optional `src/semgrep.mjs` produce pre-analysis hints,
  `src/plan.mjs` batches files by risk within the budget, and each batch gets one specialist review and one
  adversarial refutation as tool-less `claude -p` runs (`src/claude.mjs`) whose answers must match
  `src/schemas/*.schema.json`. Candidates rated below medium are dropped before refutation. Only candidates the
  refuter confirms with confidence of at least 0.6 are reported, with the severity, category and lines it corrects.
  If refutation fails, nothing is reported. Hints steer reviewers and are never reported on their own.
- Prompts are files: change reviewer behaviour in `src/agents/` and `src/skills/`, not in code. Every category must
  come from `src/taxonomy.mjs`. Never put benchmark contract names, addresses, program ids or code snippets in
  prompts, checklists, rules or tests.
- Budget and time: `MAXWELL_EVAL_BUDGET_USD` (or `MAXWELL_BUDGET_USD`, default 5) is the total. Each nested run gets
  `--max-budget-usd` taken from what is left, and the total spent is reported in `runs[0].properties.costUsd`.
  `MAXWELL_DEADLINE_MS` (default 18 minutes) bounds the wall clock. `MAXWELL_REVIEW_MODEL` and
  `MAXWELL_REFUTE_MODEL` default to `opus`, `MAXWELL_CONCURRENCY` to 3, and `MAXWELL_CLAUDE_BIN` overrides the CLI.
- Optional tools are detected, never required. Semgrep is the only one wired in so far. Solidity uses
  Decurity/semgrep-smart-contracts `solidity/security` and Solana uses semgrep/semgrep-rules `rust/`, each pinned
  to a full commit in `src/semgrep.mjs`. The rules are fetched once at that commit into
  `$XDG_CACHE_HOME/maxwell-web3/semgrep-rules` (or into `MAXWELL_SEMGREP_RULES_DIR`, which offline hosts can seed
  with `<repo>@<sha>/` checkouts that contain a `.maxwell-pinned` marker). `MAXWELL_SEMGREP_FETCH=0` forbids
  fetching, `MAXWELL_SEMGREP=0` disables Semgrep, and `MAXWELL_SEMGREP_CONFIG` adds more rule paths. Other tools
  (slither, solc-select, mythril, echidna, forge, anchor, cargo-audit) must follow the same pattern: detect, run
  offline, use the output as hints, and degrade to a notification. Aderyn is archived upstream, so do not add it.
- Tests: `npm run test:web3` (part of `npm test`) uses stand-in `claude` and `semgrep` CLIs from `test/fixtures/`.
  Add a `node --test` case for every new deterministic module.
