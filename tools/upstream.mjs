#!/usr/bin/env node
// Which Antseed release this repository matches, and what a newer one changes.
//
//   node tools/upstream.mjs --check [checkout]       the pins agree with each other, and with a checkout
//   node tools/upstream.mjs --diff COMMIT [checkout]  official files we follow that changed since the pin
//   node tools/upstream.mjs --to COMMIT [checkout]    move every pin. Fails if a followed file changed
//                                                     and --reviewed isn't given
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const file = join(root, 'upstream.json');
export const pins = JSON.parse(readFileSync(file, 'utf8'));

/** Stops a tool that rewrites or imports official code it wasn't checked against. */
export function expectCheckout(checkout, ...packages) {
  const version = (dir) => JSON.parse(readFileSync(join(checkout, dir, 'package.json'), 'utf8')).version;
  if (version('apps/cli') !== pins.cli) throw new Error(`Expected Antseed CLI ${pins.cli}, found ${version('apps/cli')}. See tools/upstream.mjs`);
  for (const dir of packages.length ? packages : Object.keys(pins.packages)) {
    if (version(dir) !== pins.packages[dir]) throw new Error(`Expected ${dir} ${pins.packages[dir]}, found ${version(dir)}. See tools/upstream.mjs`);
  }
}

const SKIP = new Set(['build', '.blood', '.git', 'node_modules', 'vendor']);
function* sources(dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (/\.(blood|mjs|c)$/.test(entry.name)) yield path;
  }
}

/** Official source files named anywhere in our sources: `apps/cli/src/x.ts`, or `proxy/x.ts` for short. */
export function followed(checkout) {
  const official = execFileSync('git', ['-C', checkout, 'ls-files', '--', 'apps/*.ts', 'apps/*.tsx', 'packages/*.ts', 'plugins/*.ts'],
    { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter((path) => path && !/\.(test|spec|d)\.tsx?$/.test(path));
  const found = new Map();
  for (const path of sources()) {
    const text = readFileSync(path, 'utf8');
    for (const [name] of text.matchAll(/(?:[\w@-]+\/)+[\w.-]+\.tsx?\b/g)) {
      const matches = official.filter((candidate) => candidate === name || candidate.endsWith('/' + name));
      for (const match of matches) found.set(match, [...(found.get(match) ?? []), relative(root, path)]);
    }
  }
  return new Map([...found].map(([key, ours]) => [key, [...new Set(ours)]]));
}

function changed(checkout, to) {
  const names = execFileSync('git', ['-C', checkout, 'diff', '--name-only', pins.commit, to], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n');
  const ours = followed(checkout);
  return names.filter((name) => ours.has(name)).map((name) => ({ name, ours: ours.get(name) }));
}

const show = (checkout, commit, path) => execFileSync('git', ['-C', checkout, 'show', `${commit}:${path}`], { encoding: 'utf8', maxBuffer: 1 << 28 });

/** Every other place that repeats a pin. CI reads the commit from upstream.json itself. */
function rewrites(next) {
  const constant = (name, value) => [new RegExp(`(pub const ${name}: \\w+ = )("?)[^"\\n]+\\2`), `$1$2${value}$2`];
  return [
    ['shared/upstream.blood', [constant('CLI', next.cli), constant('CONSOLE', next.packages['apps/gateway-console']), constant('DATABASE', next.database)]],
    ['.github/workflows/check.yml', [[/ref: [0-9a-f]{40} # [\d.]+/g, `ref: ${next.commit} # ${next.cli}`]]],
    ['README.md', [[/@antseed\/cli@[\d.]+/g, `@antseed/cli@${next.cli}`], [/You need Antseed [\d.]+ /, `You need Antseed ${next.cli} `],
      [/a built Antseed [\d.]+ checkout/, `a built Antseed ${next.cli} checkout`], [/git checkout [0-9a-f]+/, `git checkout ${next.commit.slice(0, 9)}`],
      [/at the [\d.]+ CLI executable/, `at the ${next.cli} CLI executable`]]],
    ['AGENTS.md', [[/^[\d.]+ \(commit `[0-9a-f]+`\)/m, `${next.cli} (commit \`${next.commit.slice(0, 9)}\`)`]]],
    ['docs/native-buyer.md', [[/a built Antseed [\d.]+ checkout/, `a built Antseed ${next.cli} checkout`]]],
  ];
}

function apply(next, write) {
  const stale = [];
  for (const [name, rules] of rewrites(next)) {
    const path = join(root, name);
    let text = readFileSync(path, 'utf8');
    for (const [pattern, value] of rules) {
      if (!new RegExp(pattern.source, pattern.flags.replace('g', '')).test(text)) throw new Error(`${name} no longer has ${pattern}`);
      const updated = text.replace(pattern, value);
      if (updated !== text) stale.push(`${name}: ${pattern}`);
      text = updated;
    }
    if (write) writeFileSync(path, text);
  }
  return stale;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const reviewed = args.includes('--reviewed');
  const [mode, ...rest] = args.filter((arg) => arg !== '--reviewed');
  if (mode === '--check') {
    const stale = apply(pins, false);
    if (stale.length) { console.error('Pins differ from upstream.json:\n  ' + stale.join('\n  ')); process.exit(1); }
    if (rest[0]) {
      const checkout = resolve(rest[0]);
      expectCheckout(checkout);
      // Each migration is one step of the database's user_version.
      const { MIGRATIONS } = await import(pathToFileURL(join(checkout, 'apps/cli/dist/gateway/store-migrations.js')));
      if (MIGRATIONS.length !== pins.database) throw new Error(`Antseed's database is at ${MIGRATIONS.length}, ours at ${pins.database}. Port the new migrations first`);
    }
    console.log(`Antseed ${pins.cli}, ${pins.commit.slice(0, 9)}`);
  } else if (mode === '--diff' || mode === '--to') {
    const checkout = resolve(rest[1] ?? join(root, '../antseed-upstream'));
    const commit = execFileSync('git', ['-C', checkout, 'rev-parse', `${rest[0]}^{commit}`], { encoding: 'utf8' }).trim();
    const files = changed(checkout, commit);
    for (const { name, ours } of files) console.log(`${name}\n    ${ours.join(', ')}`);
    console.log(`${files.length} followed files changed between ${pins.cli} and ${commit.slice(0, 9)}`);
    if (mode === '--to') {
      if (files.length && !reviewed) { console.error('Port or rule out each change, then repeat with --reviewed.'); process.exit(1); }
      const version = (dir) => JSON.parse(show(checkout, commit, `${dir}/package.json`)).version;
      const next = { cli: version('apps/cli'), commit, packages: Object.fromEntries(Object.keys(pins.packages).map((dir) => [dir, version(dir)])), database: pins.database };
      writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
      apply(next, true);
      console.log(`Now at Antseed ${next.cli}. Build that checkout and run the tests.`);
    }
  } else {
    console.error('usage: node tools/upstream.mjs --check [checkout] | --diff COMMIT [checkout] | --to COMMIT [checkout] [--reviewed]');
    process.exit(2);
  }
}
