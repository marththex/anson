// Sync each task's "- Acceptance:" list in docs/plan.md from docs/plan.json.
const fs = require('fs');
const root = process.argv[2];
const plan = JSON.parse(fs.readFileSync(root + '/docs/plan.json', 'utf8'));
const raw = fs.readFileSync(root + '/docs/plan.md', 'utf8');
const nl = raw.includes('\r\n') ? '\r\n' : '\n';
const lines = raw.split(/\r?\n/);
let changed = 0;
const missing = [];
for (const t of plan.tasks) {
  const head = lines.findIndex((l) => l.startsWith('### ' + t.id + ' '));
  if (head < 0) { missing.push(t.id); continue; }
  let i = head + 1;
  while (i < lines.length && !lines[i].startsWith('### ') && lines[i] !== '- Acceptance:') i++;
  if (lines[i] !== '- Acceptance:') { missing.push(t.id + '(no acceptance)'); continue; }
  let j = i + 1;
  while (j < lines.length && lines[j].startsWith('  - ')) j++;
  const next = t.acceptance.map((a) => '  - ' + a);
  const old = lines.slice(i + 1, j);
  if (old.join('\n') !== next.join('\n')) {
    lines.splice(i + 1, j - i - 1, ...next);
    changed++;
  }
}
fs.writeFileSync(root + '/docs/plan.md', lines.join(nl));
console.log('tasks updated:', changed, 'missing:', missing.join(',') || 'none');
