// Extracts the README quick-start commands and checks the files they name (design 17.7).
// `tsx scripts/check-quickstart.ts` validates; `--print` prints the commands, one per line, for
// scripts/docker-smoke.sh to run as written.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const START = '<!-- quickstart -->';
const END = '<!-- /quickstart -->';

/** Commands from fenced blocks between the quick-start markers (blank lines and # comments dropped). */
export function extractQuickstartCommands(readme: string): string[] {
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('README quick-start markers not found');
  }
  const section = readme.slice(start + START.length, end);
  const commands: string[] = [];
  let inFence = false;
  for (const line of section.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    const text = line.trim();
    if (inFence && text !== '' && !text.startsWith('#')) commands.push(text);
  }
  return commands;
}

function composeProfiles(compose: string): Set<string> {
  const profiles = new Set<string>();
  for (const match of compose.matchAll(/^\s+profiles:\s*\[([^\]]*)\]/gm)) {
    for (const name of (match[1] ?? '').split(',')) profiles.add(name.trim().replace(/['"]/g, ''));
  }
  return profiles;
}

/** Returns a list of problems (empty when every command and path it names exists). */
export function validateQuickstart(commands: readonly string[], root: string): string[] {
  const problems: string[] = [];
  if (commands.length === 0) return ['no commands between the quick-start markers'];
  const at = (path: string): string => join(root, path);
  const composeFile = at('compose.yaml');
  const scripts = (
    JSON.parse(readFileSync(at('package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    }
  ).scripts;
  for (const command of commands) {
    const words = command.split(/\s+/);
    if (words[0] === 'cp') {
      const source = words[1];
      if (source === undefined || !existsSync(at(source)))
        problems.push(`missing file: ${command}`);
    } else if (words[0] === 'docker' && words[1] === 'compose') {
      if (!existsSync(composeFile)) {
        problems.push(`compose.yaml is missing: ${command}`);
        continue;
      }
      const known = composeProfiles(readFileSync(composeFile, 'utf8'));
      words.forEach((word, i) => {
        if (word === '--profile' && !known.has(words[i + 1] ?? '')) {
          problems.push(`unknown Compose profile "${words[i + 1] ?? ''}": ${command}`);
        }
      });
    } else if (words[0] === 'npm' && words[1] === 'run') {
      if (scripts?.[words[2] ?? ''] === undefined) problems.push(`unknown npm script: ${command}`);
    } else if (words[0] === 'bash' || words[0] === 'node') {
      const file = words[1];
      if (file === undefined || !existsSync(at(file))) problems.push(`missing script: ${command}`);
    } else {
      problems.push(`unrecognised command: ${command}`);
    }
  }
  return problems;
}

function main(): void {
  const root = process.cwd();
  const commands = extractQuickstartCommands(readFileSync(join(root, 'README.md'), 'utf8'));
  if (process.argv.includes('--print')) {
    console.log(commands.join('\n'));
    return;
  }
  const problems = validateQuickstart(commands, root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-quickstart: ${problem}`);
    process.exit(1);
  }
  console.log(`check-quickstart: ${commands.length} commands ok`);
}

if (/check-quickstart\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) main();
