# Detection baseline

Measured on public benchmarks to calibrate expectations and justify the exploit-reproduction and
independent-review layers. Scanners alone miss whole classes, so unreviewed scanner output is never a finding.

## EVM — SmartBugs Curated (143 labelled contracts)

Category-level detection (a hit means the tool raised at least one finding mapping to the contract's
labelled DASP category):

| tool | detection |
|---|---|
| Slither | 68% (97/143) |
| Semgrep (Solidity security rules) | 7% (10/143) |
| combined | 73% (105/143) |

Slither is strong on reentrancy (94%), unchecked low-level calls (98%) and time manipulation (100%), and
weak on access-control (39%) and front-running (0%). Semgrep adds arithmetic coverage (60%) where Slither
is weak (7%). The weak and uncovered classes are where exploit reproduction and human review add the value.

## Solana — sealevel-attacks (11 vulnerability classes)

Anchor-aware structural checks separate the `insecure` variant from the `secure`/`recommended` variants
across all 11 classes with no false positives on that set. These checks are calibrated on the benchmark, so
treat the figure as a ceiling, not a field number; real coverage needs Anchor-aware semantic analysis plus
exploit reproduction. `cargo-audit` additionally reports dependency advisories (a supply-chain check, not a
per-class logic detector).

## Takeaway

The numbers support a human-in-the-loop model: AI does the core analysis and reproduction, and a qualified
reviewer verifies critical findings before sign-off. No scanner here reaches full coverage on its own.
