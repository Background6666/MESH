// Portable desktop preview. Configure BEFORE importing modules that resolve their homes at load time.
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const home = resolve(process.env.MESH_BETA_HOME || join(dirname(root), basename(root) + '.local'));
const port = Number(process.env.MESH_BETA_PORT ?? '41942');
const rel = relative(root, home);
// The portable preview only uses the dedicated distro after an explicit opt-in.
const sandbox = process.env.MESH_BETA_SANDBOX === 'wsl:MESH-Probe' ? 'wsl:MESH-Probe' : 'off';

if (Number(process.versions.node.split('.')[0]) < 24) throw Error('MESH Beta 需要 Node.js 24 或更新版本。');
if (!Number.isInteger(port) || port < 1024 || port > 65534 || [41841,41842,41843].includes(port)) {
  throw Error('请用 MESH_BETA_PORT 指定 1024–65534 内空闲端口，避开 41841–41843。');
}
if (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)) throw Error('请把 MESH_BETA_HOME 设在源码目录之外。');
for (const key of Object.keys(process.env)) {
  if (/^(?:AI_STUDIO_|MESH_)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  AI_STUDIO_HOME: home,
  AI_STUDIO_DB: join(home, 'studio.sqlite'),
  AI_STUDIO_PORT: String(port),
  AI_STUDIO_MOBILE_PORT: String(port + 1),
  AI_STUDIO_BROWSER_PROFILE: join(home, 'browser-profile'),
  AI_STUDIO_SKILLS_DIR: join(home, 'skills'),
  MESH_SKILL_LIBRARY_DIR: join(home, 'skill-library'),
  MESH_URL: 'http://127.0.0.1:' + port,
  MESH_AGENT_SANDBOX: sandbox,
  MESH_AUTODETECT: '0',
  MESH_DISABLE_AUTOMATIONS: '1',
});
process.chdir(root);
process.argv = process.argv.slice(0, 2);
try {
  mkdirSync(home, {recursive: true, mode: 0o700});
  const { startDesktop } = await import('./src/desktop.ts');
  const {server} = await startDesktop({autoDetect:false, disableAutomations:true});
  console.log('MESH 桌面 Beta · 用浏览器打开上方地址，Ctrl+C 停止。');
  console.log('本机数据目录 ' + home);
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (err) {
  console.error(err?.code === 'EADDRINUSE'
    ? '端口被占用，未接管已有服务。请设置 MESH_BETA_PORT 后重试。'
    : '启动失败 ' + (err?.message || err));
  process.exitCode = 1;
}
