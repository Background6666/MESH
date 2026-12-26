// verify-all 分片 hook：node --import <本文件> --test test/studio.test.ts
// 只在设置了 MESH_SHARD_TARGET（被分片测试文件的绝对路径）的进程内生效：
//   1) 把目标文件里的 `import test from 'node:test'` 重定向到 studio-shard-node-test.mjs；
//   2) 在目标文件源码末尾追加一行“注册结束”信号，让包装模块在全部顶层用例登记完后统一分配。
// 不改测试文件本身、不改断言；未设置环境变量时什么都不做，直接 `node --test test/studio.test.ts` 行为不变。
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const targetPath = process.env.MESH_SHARD_TARGET;
if (targetPath) {
  const target = pathToFileURL(targetPath).href.toLowerCase();
  const wrapper = new URL('./studio-shard-node-test.mjs', import.meta.url).href;
  const same = url => typeof url === 'string' && url.toLowerCase() === target;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:test' && same(context.parentURL)) return { url: wrapper, format: 'module', shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      const loaded = next(url, context);
      if (!same(url)) return loaded;
      // 追加在最后一行之后，不影响原有行号；模块求值（含顶层 await）全部完成后才执行。
      const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
      return { ...loaded, source: `${source}\n;globalThis[Symbol.for('mesh.verify.shard.flush')]?.();\n` };
    },
  });
}
