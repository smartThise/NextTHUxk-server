import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [checkout, ref = 'HEAD'] = process.argv.slice(2);
if (!checkout) throw new Error('Usage: npm run sync:plugin -- /path/to/NextTHUxk [commit]');
const git = args => execFileSync('git', ['-C', checkout, ...args]);
const revision = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString().trim();
const read = filename => git(['show', `${revision}:${filename}`]);
const manifest = JSON.parse(read('manifest.json'));
const files = [...manifest.content_scripts[0].js, 'content.css', 'icons/48.png'];
const root = new URL('../public/workbench/', import.meta.url);
const replace = (source, from, to) => {
  if (source.split(from).length !== 2) throw new Error(`Plugin adapter no longer matches: ${from}`);
  return source.replace(from, to);
};
for (const filename of files) {
  if (!/^[a-z0-9/_.-]+$/i.test(filename) || filename.split('/').some(part => part.startsWith('.'))) throw new Error('Unexpected asset path');
  let source = read(filename);
  if (filename === 'src/config.js') {
    source = replace(source.toString(), "NX.browser = typeof browser !== 'undefined' ? browser : chrome;", 'NX.browser = window.NXStandalone.browser;');
  }
  if (filename === 'content.js') {
    source = replace(source.toString(), 'if (!/zhjwxk|zhjw\\.cic|webvpn/.test(location.hostname)) return;', 'if (!window.NXStandalone) return;');
    source = replace(source, 'state.BASE = location.origin;', "state.BASE = location.origin + '/campus';");
    source = replace(source, "state.isZhjwxk = location.hostname === 'zhjwxk.cic.tsinghua.edu.cn';", 'state.isZhjwxk = true;');
    source = replace(source, "console.log(TAG, 'ready');", "console.log(TAG, 'ready');\nawait window.NXStandalone.mount(NX);");
  }
  if (filename === 'src/update.js') {
    // Standalone releases are deployed as one unit.
    source = 'NX.checkUpdate = async function () {};\n';
  }
  await mkdir(new URL(path.posix.dirname(filename) + '/', root), { recursive: true });
  await writeFile(new URL(filename, root), source);
}
const info = { version: manifest.version, revision, upstream: 'https://github.com/smartThise/NextTHUxk', assets: files };
await writeFile(new URL('origin.json', root), JSON.stringify(info, null, 2) + '\n');
console.log(`Aligned NextTHUxk ${manifest.version} with ${revision}`);
