import {
  formatBrandViolations,
  formatStaleAllowlistEntries,
  scanPathDetailed,
} from "../src/policy/brandGuard.ts";

const args = process.argv.slice(2);
let bundleMode = false;
let target = ".";
for (const arg of args) {
  if (arg === "--bundle") {
    bundleMode = true;
    continue;
  }
  target = arg;
}

const { violations, staleAllowlistEntries } = await scanPathDetailed(target, { bundleMode });

if (staleAllowlistEntries.length > 0) {
  process.stderr.write(`${formatStaleAllowlistEntries(staleAllowlistEntries)}\n`);
}
if (violations.length > 0) {
  process.stderr.write(`${formatBrandViolations(violations)}\n`);
  process.exitCode = 1;
}
