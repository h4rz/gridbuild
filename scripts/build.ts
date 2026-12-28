// Runs when Gridbuild is packed or installed from git (`prepare` in package.json): writes src/ as
// plain JavaScript to dist/, because Node won't strip types from files inside node_modules.
// From a clone you never need it: run src/cli.ts.
import { globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
for (const file of globSync('**/*.ts', { cwd: join(root, 'src') })) {
  const js = stripTypeScriptTypes(readFileSync(join(root, 'src', file), 'utf8'))
    .replace(/((?:\bfrom |\bimport\()'\.[^']*)\.ts'/g, "$1.js'");
  const out = join(dist, file.replace(/\.ts$/, '.js'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, js);
}
