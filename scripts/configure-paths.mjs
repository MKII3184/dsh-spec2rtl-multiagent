/**
 * Rebinds plugin & hook paths inside cordis*.patch.yml and .dsh/cordis.patch.yml
 * to match the current local clone directory cleanly (supports paths with spaces).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const hooksRoot = path.join(repoRoot, 'spec2rtl-dsh-hooks').replace(/\\/g, '/');

const targets = [
  path.join(repoRoot, '.dsh', 'cordis.patch.yml'),
  path.join(repoRoot, 'spec2rtl-dsh-hooks', 'cordis.patch.yml'),
  path.join(repoRoot, 'spec2rtl-dsh-hooks', 'cordis.native.patch.yml'),
  path.join(repoRoot, 'spec2rtl-dsh-hooks', 'cordis.multiagent.patch.yml'),
];

const QUOTED_HOOKS_RE = /(['"])[^'"\r\n]*\/spec2rtl-dsh-hooks([^'"\r\n]*)\1/g;

for (const filePath of targets) {
  if (!fs.existsSync(filePath)) continue;
  const before = fs.readFileSync(filePath, 'utf8');
  const after = before.replace(QUOTED_HOOKS_RE, (_match, quote, suffix) => `${quote}${hooksRoot}${suffix}${quote}`);
  if (after !== before) {
    fs.writeFileSync(filePath, after, 'utf8');
    console.log(`Updated paths in ${path.relative(repoRoot, filePath)} -> ${hooksRoot}`);
  } else {
    console.log(`Already configured: ${path.relative(repoRoot, filePath)}`);
  }
}
