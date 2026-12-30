// Copyright 2026 AIVory, Inc.
// SPDX-License-Identifier: Apache-2.0
// Smoke-test a COMPILED slaide-engine binary: export a deck with code blocks and compare the text.
//   node scripts/check-engine.mjs <path/to/slaide-engine[.exe]>
//
// The vitest suite runs the TypeScript under node, so it cannot see what `bun build --compile`
// does to the code. In 1.3.0 bun 1.3.5 broke a regex literal that held a raw NUL character, and
// every code block showed as "slfence0". `build:engine` runs this after every compile.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = process.argv[2];
const engine = [arg, `${arg}.exe`].map((p) => resolve(p)).find((p) => existsSync(p));
if (!arg || !engine) {
  console.error(`check-engine: no engine binary at ${arg}`);
  process.exit(1);
}

const DECK = `---
master: ./blank.slaide.yaml
---
layout: title-content
---
:: title ::
Code
:: body ::
Before

\`\`\`yaml
stages:

  - build-marker <x> & $HOME
\`\`\`

~~~
:: second-marker ::
~~~
`;

const themes = join(dirname(fileURLToPath(import.meta.url)), '..', 'themes');
const dir = mkdtempSync(join(tmpdir(), 'slaide-check-'));
const problems = [];
try {
  const deck = join(dir, 'deck.slaide');
  const out = join(dir, 'deck.html');
  writeFileSync(deck, DECK, 'utf8');
  copyFileSync(join(themes, 'blank.slaide.yaml'), join(dir, 'blank.slaide.yaml'));
  execFileSync(engine, ['export-html', deck, '--out', out], { stdio: ['ignore', 'ignore', 'inherit'] });
  const html = readFileSync(out, 'utf8');
  if (html.includes('slfence')) problems.push('a code-block placeholder ("slfence") is in the output');
  if (html.includes('\ufffd')) problems.push('a broken character (U+FFFD) is in the output');
  for (const text of ['stages:\n\n  - build-marker &lt;x&gt; &amp; $HOME', ':: second-marker ::']) {
    if (!html.includes(text)) problems.push(`the code text is missing: ${JSON.stringify(text)}`);
  }
  // bun on Windows throws EEXIST when it makes an existing OneDrive folder again, and then no deck
  // there can be saved. The target is a folder, so the engine must fail later and writes nothing.
  const cloud = process.platform === 'win32' && process.env.OneDrive;
  const target = cloud && existsSync(cloud) && readdirSync(cloud, { withFileTypes: true }).find((d) => d.isDirectory());
  if (target) {
    const r = spawnSync(engine, ['pack', deck, '--out', join(cloud, target.name)], { encoding: 'utf8' });
    if (/EEXIST.*mkdir/.test(r.stderr)) problems.push(`cannot save to OneDrive: ${r.stderr.trim()}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (problems.length) {
  console.error(`check-engine: FAIL ${engine}\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`check-engine: ok ${engine}`);
