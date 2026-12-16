#!/usr/bin/env node
// Checks that every commit in a git revision range has a Developer Certificate of Origin
// sign-off trailer ("Signed-off-by: Name <email>"). Exits 1 when any commit lacks one.
//
// Usage: node scripts/check-dco.mjs <rev-range>   (for example: origin/main..HEAD)

import { execFileSync } from 'node:child_process';

const SIGNOFF = /^Signed-off-by: .+ <[^<>\s]+@[^<>\s]+>\s*$/m;

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const range = process.argv[2];
if (!range) {
  console.error('usage: node scripts/check-dco.mjs <rev-range>');
  process.exit(2);
}

let shas;
try {
  shas = git(['rev-list', '--no-merges', range])
    .split('\n')
    .filter((line) => line.length > 0);
} catch (error) {
  console.error(`check-dco: cannot list commits for "${range}": ${String(error)}`);
  process.exit(2);
}

if (shas.length === 0) {
  console.log(`check-dco: no commits in ${range}`);
  process.exit(0);
}

const missing = [];
for (const sha of shas) {
  const message = git(['show', '-s', '--format=%B', sha]);
  if (!SIGNOFF.test(message)) {
    missing.push(sha);
  }
}

if (missing.length > 0) {
  for (const sha of missing) {
    const subject = git(['show', '-s', '--format=%h %s', sha]).trim();
    console.error(`check-dco: missing Signed-off-by: ${subject}`);
  }
  console.error(
    `check-dco: ${missing.length} of ${shas.length} commit(s) lack a sign-off. Use "git commit -s".`,
  );
  process.exit(1);
}

console.log(`check-dco: ${shas.length} commit(s) in ${range} are signed off`);
