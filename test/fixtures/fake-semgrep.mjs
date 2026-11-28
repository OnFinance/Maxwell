#!/usr/bin/env node
// Stand-in for the `semgrep` CLI used by tests. `--version` prints a version; `scan` reports one match on every
// line containing `.call{` and writes its argv to $FAKE_SEMGREP_LOG. FAKE_SEMGREP_MODE=fail exits 2 with an error.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.0.0-fake');
  process.exit(0);
}
if (process.env.FAKE_SEMGREP_LOG) fs.writeFileSync(process.env.FAKE_SEMGREP_LOG, JSON.stringify(args));
if (process.env.FAKE_SEMGREP_MODE === 'fail') {
  process.stdout.write(JSON.stringify({ results: [], errors: [{ type: 'InvalidRuleSchemaError', message: 'bad rule' }] }));
  process.exit(2);
}
const targets = args.slice(args.indexOf('--') + 1);
const results = [];
for (const t of targets) {
  fs.readFileSync(t, 'utf8').split('\n').forEach((line, i) => {
    if (line.includes('.call{')) {
      results.push({
        check_id: 'solidity.security.fake-low-level-call',
        path: t,
        start: { line: i + 1, col: 1 },
        end: { line: i + 1, col: 10 },
        extra: { message: 'low-level call\n  with value', severity: 'WARNING' },
      });
    }
  });
}
// A match in a file that was not passed in must be ignored.
results.push({ check_id: 'x.y.z', path: '/elsewhere/Other.sol', start: { line: 3 }, end: { line: 3 }, extra: {} });
process.stdout.write(JSON.stringify({ results, errors: [] }));
