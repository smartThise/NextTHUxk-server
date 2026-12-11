import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { create } from 'tar';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const target = path.join(root, 'public/source');
const archive = path.join(target, 'nextthuxk-source.tgz');
const plugin = JSON.parse(await readFile(path.join(root, 'public/workbench/origin.json'), 'utf8'));
const cryptoRoot = path.dirname(require.resolve('sm-crypto/package.json'));
await copyFile(path.join(cryptoRoot, 'dist/sm2.js'), path.join(root, 'public/assets/sm2.js'));
await copyFile(path.join(cryptoRoot, 'LICENCE_MIT'), path.join(root, 'public/assets/sm2-license.txt'));

// The artifact uses a fixed allowlist. Never archive the checkout, deployment directory, or Node process state.
async function codeUnder(dir) {
  const result = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) result.push(...await codeUnder(file));
    else if (entry.isFile() && /\.(?:mjs|ts|js|css|png|json|txt)$/i.test(file)) result.push(file);
  }
  return result;
}
const files = [
  'README.md', 'LICENSE', 'package.json', 'package-lock.json', 'server.ts', 'campus.ts', 'Dockerfile', '.dockerignore', '.gitignore',
  'worker.ts', 'wrangler.jsonc', 'render.yaml',
  'public/login.html', 'public/app.html', 'public/source.html',
  ...await codeUnder('scripts'), ...await codeUnder('test'),
  ...await codeUnder('pages'),
  ...await codeUnder('public/assets'), ...await codeUnder('public/workbench'),
].sort();
const digests = Object.fromEntries(await Promise.all(files.map(async file => [file, sha256(await readFile(path.join(root, file)))])));
let serverRevision = process.env.SOURCE_REVISION || process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RENDER_GIT_COMMIT || '';
let modified = false;
try {
  if (!serverRevision) serverRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  modified = Boolean(execFileSync('git', ['status', '--porcelain', '--', ...files], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).length);
} catch { /* Source archives and container images need not include .git. */ }
if (!/^[0-9a-f]{40,64}$/i.test(serverRevision)) serverRevision = '';
await mkdir(target, { recursive: true });
await create({ cwd: root, file: archive, portable: true, gzip: true, mtime: new Date(0) }, files);
await writeFile(path.join(target, 'manifest.json'), JSON.stringify({
  serverRevision, modified, plugin, archiveSha256: sha256(await readFile(archive)), files: digests,
}, null, 2) + '\n');
console.log(`Prepared NextTHUxk ${plugin.version} and auditable source archive`);
