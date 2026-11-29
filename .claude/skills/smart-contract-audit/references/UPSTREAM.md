# Upstream attribution

This skill's method and taxonomy draw on public, openly-licensed sources:

- **DASP Top 10** (decentralized application security project) — EVM vulnerability taxonomy.
- **SmartBugs Curated** (MIT) — labelled Solidity vulnerability dataset used for the EVM detection baseline.
  https://github.com/smartbugs/smartbugs-curated
- **sealevel-attacks** (coral-xyz) — Solana/Anchor insecure/secure example programs used for the Solana
  baseline and the account-rule taxonomy. https://github.com/coral-xyz/sealevel-attacks
- **Slither** (AGPL-3.0, Trail of Bits) — Solidity static analysis.
- **Semgrep** with community Solidity security rules — pattern analysis.
- **Foundry** — EVM build, test and local-chain exploit reproduction.
- **Anchor**, **Solana CLI / LiteSVM**, **cargo-audit** — Solana build, in-process testing and dependency advisories.

Benchmark datasets are used in the OnFinance lab for calibration only; they are not vendored into this
repository. Only the derived method, taxonomy and measured figures are recorded here.
