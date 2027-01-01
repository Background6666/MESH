// 分片进程里替代 studio.test.ts 的 `node:test`（由 studio-shard-hook.mjs 重定向）。
// 模块求值期间的顶层 test() 先全部登记，求值结束后按 studio-shards.mjs 的确定性计划，只把本分片的用例交给真正的 node:test，
// 顺序保持原文件中的相对顺序。未分到本分片的用例既不运行也不登记，所以不会计入 skipped。
// 每个分片把完整登记清单和本分片计划写入 MESH_SHARD_MANIFEST，汇总器据此核对“每个用例恰好运行一次”。
import * as nodeTest from 'node:test';
import { writeFileSync } from 'node:fs';
import { loadWeights, planShards } from './studio-shards.mjs';

export * from 'node:test';

const index = Number(process.env.MESH_SHARD_INDEX);
const count = Number(process.env.MESH_SHARD_COUNT);
const manifestPath = process.env.MESH_SHARD_MANIFEST;
const weightsPath = process.env.MESH_SHARD_WEIGHTS || '';
if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count || !manifestPath) {
  throw new Error(`studio 分片环境变量无效：MESH_SHARD_INDEX=${process.env.MESH_SHARD_INDEX} MESH_SHARD_COUNT=${process.env.MESH_SHARD_COUNT} MESH_SHARD_MANIFEST=${manifestPath}`);
}

const pending = [];
let flushed = false;
let lateCalls = 0;
const manifest = { index, count, pid: process.pid, node: process.version, weightsPath, weightsSha256: null, registered: [], assigned: [], lateCalls: 0 };

function testName(args) {
  if (typeof args[0] === 'string') return args[0];
  const options = args.find(a => a && typeof a === 'object');
  const fn = args.find(a => typeof a === 'function');
  return options?.name || fn?.name || '<anonymous>';
}

function writeManifest() {
  manifest.lateCalls = lateCalls;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function shardTest(...args) {
  if (!flushed) {
    pending.push(args);
    return undefined;
  }
  // 求值结束后的调用（例如用例体内再调用默认导出的 test()）属于正在运行的父用例，原样交给 node:test；
  // 若它实际成了顶层用例，汇总器会把它当作“多余/重复”判失败。
  lateCalls++;
  writeManifest();
  return nodeTest.test(...args);
}
for (const key of Object.keys(nodeTest.test)) shardTest[key] = nodeTest.test[key];

globalThis[Symbol.for('mesh.verify.shard.flush')] = () => {
  if (flushed) return;
  flushed = true;
  const names = pending.map(testName);
  const weights = loadWeights(weightsPath);
  const plan = planShards(names, count, weights.tests);
  manifest.weightsSha256 = weights.sha256;
  manifest.registered = names;
  manifest.assigned = plan.flatMap((shard, ordinal) => (shard === index ? [ordinal] : []));
  writeManifest();
  for (const ordinal of manifest.assigned) nodeTest.test(...pending[ordinal]);
};

export default shardTest;
export { shardTest as test };
