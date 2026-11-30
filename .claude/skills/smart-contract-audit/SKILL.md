---
name: smart-contract-audit
description: Audit EVM (Solidity) and Solana (Rust/Anchor) smart contracts in Maxwell's audit-smart-contracts workflow. Covers the vulnerability taxonomy, the pinned analyser toolchain, sandbox-only exploit reproduction, and the evidence and regulatory-mapping rules a finding must satisfy before it reaches the SOC ledger.
license: MIT-derived; see references/UPSTREAM.md
compatibility: Requires Node.js 22 and a Maxwell application repository checkout. Analyser and exploit-reproduction steps additionally require the configured Maxwell sandbox executor.
metadata:
  author: OnFinance
  version: 0.1.0
allowed-tools: Read Grep Glob Bash(node .claude/scripts/toolchain/scan.mjs *) Bash(node .claude/scripts/sandbox/exec.mjs *) Bash(node .claude/scripts/soc/*)
x-maxwell:
  kind: capability
---
# Smart-contract audit

Use this skill for `audit-smart-contracts`. It audits the smart contracts behind a registered application
and records evidence-backed, regulator-mapped findings in the state-of-controls ledger.

## Audit contract

1. Identify the lower-trust caller, the accepted input or account, the intended on-chain control, the
   crossed trust boundary, the affected asset or principal, and the concrete on-chain result for every
   candidate. A finding names all six.
2. Static source inspection is read-only. Any compilation, analyser or exploit run happens only through
   Maxwell's configured sandbox executor, never against a live chain and never with a funded wallet.
3. A candidate becomes a `confirmed` finding only when a reproduced exploit demonstrates the result, or an
   independent reviewer accepts the evidence. Otherwise it stays `needs_validation`.
4. A scanner rule firing is a candidate, not a finding. Scanners miss whole classes (see the measured
   baseline in `references/detection-baseline.md`), so unreviewed scanner output is never published.
5. Every finding cites at least one regulatory control. Prefer the most specific instrument for the
   company's jurisdiction, then global mappings. Record an open mapping gap when no catalog covers it.

## Chains and toolchain

- **EVM / Solidity:** Slither and Semgrep (with Solidity security rules) for static analysis; Foundry
  (`forge`, `anvil`) for exploit reproduction and optional mainnet-fork tests. The pinned Slither image
  ships `solc-select` but no compiler, so each contract's pragma version must be provisioned (fetched or
  pre-cached) in the executor.
- **Solana / Rust+Anchor:** Anchor build and tests, `cargo-audit` for dependency advisories, and
  Anchor-aware structural checks of account rules (signer, owner, seeds/bump, close, CPI program id,
  account-type discriminator, duplicate-mutable accounts, sysvar address).

Pinning status in `.claude/skills/scanner-toolchain/references/toolchain.json`:

- **Pinned and runnable through `scan.mjs`:** Slither (`docker.io/smartbugs/slither:0.11.6`, image-only,
  SARIF) and Semgrep (already pinned). The EVM static-analysis path runs today through the configured executor.
- **Not yet pinned:** Foundry, Anchor, the Solana CLI and `cargo-audit`. Exploit reproduction and the Solana
  analysers therefore stay plan-only until those pins and the build-execution path land. Running them another
  way, or on a live chain, is not permitted.

Never call an analyser binary directly or install one another way; run it through
`node .claude/scripts/toolchain/scan.mjs` (static scanners) or the sandbox executor. When the executor is
unavailable, record a plan-only observation and stop, per AGENTS.md section 11. When only an analyser is
unavailable (not pinned, or exit 3 for that tool), record it as plan-only in one inconclusive observation and
review the code it would cover by reading the source (`sourceKind` `agent-analysis`); never present the skipped
scan itself as a clean result.

## Vulnerability taxonomy

The fixed class list the auditor and refuter share is in `references/vulnerability-classes.md`. EVM classes
follow the DASP taxonomy; Solana classes follow the sealevel-attacks categories.

## Exploit reproduction

- EVM: generate a Foundry test that demonstrates the exploit; for protocol-level bugs, `anvil` may fork a
  network at a pinned block. Record pass/fail, the trace and gas used.
- Solana: reproduce in-process with LiteSVM or `solana-program-test`; record the transaction result.
- Store a SHA-256 for every evidence artifact. A finding carries its reproduction so it is evidence of
  exploitability, not a scanner opinion. No live-network testing in this version.

## Maxwell outputs

- EVM scanner findings use `source.kind: "sarif"` with the tool and rule id; Solana structural findings use
  `source.kind: "agent-analysis"`. Reproduced exploits attach as evidence with hashes.
- Findings, observations and controls are appended through `node .claude/scripts/soc/append.mjs`; the ledger
  is versioned with `node .claude/scripts/soc/version.mjs`. `needs_validation` candidates may become an
  inconclusive observation when they carry a valid regulatory mapping; they never become findings.
- A fingerprint over (rule id, target, location) keeps re-runs superseding rather than duplicating.

## Regulatory mapping

Map to the most specific instrument for the company's jurisdiction first, then global standards (NIST,
CIS, OWASP). For Singapore digital-asset platforms, MAS TRM is the target instrument; until a MAS control
catalog exists in `regulatory-catalogs`, cite the global controls and record MAS as an open mapping gap.

## Benchmark adapter

`node .claude/scripts/smart-contract-audit/bench.mjs --target <absolute dir> --chain ethereum|solana --out <file>`
measures this workflow; it is not a separate auditor. Each call copies the workspace to a temporary directory
(`node_modules` symlinked), seeds a throwaway company with one application whose repository checkout is a copy of
the target, sets the docker static executor with `sandbox/connect.mjs`, runs `audit-smart-contracts` through
`run-headless.mjs` (capped by `MAXWELL_EVAL_BUDGET_USD`, stopped after 19 minutes), converts the findings appended to
that company's ledger into SARIF 2.1.0 with `properties.category` in the evaluation taxonomy and the run cost in
`runs[0].properties.costUsd`, and deletes the copy. The category comes from the `[class]` tag the ledger keeper
puts at the start of each finding title, else from the analyser rule id, else from the finding's wording.
