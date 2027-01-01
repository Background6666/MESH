import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('.', import.meta.url));
const web = resolve(root, '../web');
const [outputFlag, outputPath, ...extraArgs] = process.argv.slice(2);
if (outputFlag && (outputFlag !== '--out-dir' || !outputPath || extraArgs.length)) {
  throw new Error('用法：node build.mjs [--out-dir <目录>]');
}
const dist = outputPath ? resolve(outputPath) : resolve(root, 'dist');
await mkdir(dist, { recursive: true });
await Promise.all([
  ...['mobile.js', 'mobile.css', 'manifest.webmanifest'].map(name => copyFile(resolve(web, name), resolve(dist, name))),
  cp(resolve(web, 'icons'), resolve(dist, 'icons'), { recursive: true }),
]);
const html = await readFile(resolve(web, 'mobile.html'), 'utf8');
const entry = '<script src="/mobile.js" type="module"></script>';
if (!html.includes(entry)) throw new Error('未找到 MESH 手机端入口。');
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' wss:; form-action 'none'; base-uri 'none'";
await writeFile(resolve(dist, 'index.html'), html
  .replace('<head>', '<head>\n  <meta http-equiv="Content-Security-Policy" content="' + csp + '">')
  .replace(entry, '<script src="/native-entry.js" type="module"></script>'));
await build({
  entryPoints: [resolve(root, 'native-entry.js')],
  outfile: resolve(dist, 'native-entry.js'),
  bundle: true,
  format: 'esm',
  target: 'safari16',
  external: ['./mobile.js'],
});
