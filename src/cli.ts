import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stdin, stdout } from 'node:process';
import { Studio } from './studio.ts';
import { roleNames, StudioError } from './types.ts';
import type { Model, Project } from './types.ts';

function showError(error: unknown) {
  console.error(error instanceof Error ? error.message : '发生未知错误。');
}

async function demo() {
  const studio = new Studio(':memory:');
  try {
    const modelId = 'builtin-mock';
    const project = studio.createProject({
      name: '示范项目', goal: '制作一个可用键盘操作的原创浏览器小游戏',
      general: { name: '项目统筹', modelId }, reviewer: { name: '独立审查', modelId },
    });
    const leader = studio.addMember(project.id, { name: '程序协调', role: 'LEADER', function: '游戏程序', modelId });
    studio.addMember(project.id, { name: '游戏测试', role: 'PARTICIPANT', function: '玩家', modelId, leaderId: leader.id });
    for (const member of studio.members(project.id)) {
      const result = await studio.testMember(project.id, member.id, '请描述你在这个项目里的第一项工作。');
      console.log(result.answer + '\n');
    }
    console.log('四位成员的模型连接测试完成。云端 API 费用 $0。');
  } finally {
    studio.close();
  }
}

async function main() {
  if (process.argv.includes('--demo')) {
    await demo();
    return;
  }
  const dataPath = resolve(process.env.AI_STUDIO_DB || fileURLToPath(new URL('../data/studio.sqlite', import.meta.url)));
  const studio = new Studio(dataPath);
  const input = createInterface({ input: stdin, output: stdout });
  const lines = input[Symbol.asyncIterator]();
  class Exit extends Error {}

  async function ask(label: string, defaultValue = '') {
    stdout.write(defaultValue ? `${label} [${defaultValue}]：` : `${label}：`);
    const line = await lines.next();
    if (line.done) throw new Exit();
    return line.value.trim() || defaultValue;
  }

  async function select<T>(title: string, items: T[], label: (item: T) => string): Promise<T | undefined> {
    if (!items.length) {
      console.log('目前没有可选择的项目。');
      return undefined;
    }
    console.log(`\n${title}`);
    items.forEach((item, index) => console.log(`  ${index + 1}  ${label(item)}`));
    for (;;) {
      const choice = Number(await ask('输入编号，0 返回', '0'));
      if (choice === 0) return undefined;
      if (Number.isInteger(choice) && choice >= 1 && choice <= items.length) return items[choice - 1];
      console.log('请输入列表中的编号。');
    }
  }

  const modelLabel = (model: Model) => `${model.name} · ${model.provider} / ${model.model}`;
  const chooseModel = (title = '选择模型') => select(title, studio.models(), modelLabel);
  const projectLabel = (project: Project) => project.name;

  async function configureModel(previous?: Model) {
    const name = await ask('模型配置名称', previous?.name);
    const model = await ask('Ollama 中已下载的模型标签', previous?.model);
    const port = Number(await ask('本机 Ollama 端口', String(previous?.port ?? 11434)));
    const temperature = Number(await ask('温度，0 到 2', String(previous?.temperature ?? 0.2)));
    const maxOutput = Number(await ask('最大输出 Token', String(previous?.maxOutput ?? 512)));
    const timeoutMs = 1000 * Number(await ask('每次本地请求的超时秒数', String((previous?.timeoutMs ?? 120000) / 1000)));
    const saved = studio.saveOllama({ name, model, port, temperature, maxOutput, timeoutMs }, previous?.id);
    console.log(`已保存 ${saved.name}。`);
  }

  async function manageModels() {
    for (;;) {
      console.log('\n模型设置');
      console.log(studio.models().map(modelLabel).join('\n'));
      console.log('\n1 新增 Ollama 配置  2 编辑  3 删除  4 检查连接  0 返回');
      try {
        switch (await ask('请选择', '0')) {
          case '0': return;
          case '1': await configureModel(); break;
          case '2': {
            const model = await select('编辑模型配置', studio.models().filter(item => item.provider === 'ollama'), modelLabel);
            if (model) await configureModel(model);
            break;
          }
          case '3': {
            const model = await select('删除模型配置', studio.models().filter(item => item.provider === 'ollama'), modelLabel);
            if (model && await ask(`删除 ${model.name}？输入 y 确认`, 'n') === 'y') studio.removeModel(model.id);
            break;
          }
          case '4': {
            const model = await chooseModel();
            if (model) {
              await studio.checkModel(model.id);
              console.log('模型连接检查成功。');
            }
            break;
          }
          default: console.log('请输入菜单中的编号。');
        }
      } catch (error) {
        if (error instanceof Exit) throw error;
        showError(error);
      }
    }
  }

  async function projectMenu(project: Project) {
    for (;;) {
      const members = studio.members(project.id);
      const models = studio.models();
      const memberLabel = (member: typeof members[number]) => {
        const model = models.find(item => item.id === member.modelId);
        const leader = members.find(item => item.id === member.leaderId);
        return `${member.name} · ${roleNames[member.role]} · ${member.function} · ${model?.name ?? '配置不可用'}${leader ? ` · 负责人 ${leader.name}` : ''}`;
      };
      console.log(`\n${project.name}\n目标：${project.goal}\n${members.map(memberLabel).join('\n')}`);
      console.log('\n1 添加普通负责人  2 添加参与者  3 切换成员模型  4 测试成员回答  5 调用与用量  0 返回');
      try {
        const action = await ask('请选择', '0');
        switch (action) {
          case '0': return;
          case '1':
          case '2': {
            const role = action === '1' ? 'LEADER' : 'PARTICIPANT';
            const leader = role === 'PARTICIPANT'
              ? await select('选择所属普通负责人', members.filter(item => item.role === 'LEADER'), memberLabel)
              : undefined;
            if (role === 'PARTICIPANT' && !leader) break;
            const name = await ask('成员名称');
            const identity = await ask('功能身份，例如设计、编程、玩家');
            const model = await chooseModel();
            if (model) {
              studio.addMember(project.id, { name, role, function: identity, modelId: model.id, leaderId: leader?.id });
              console.log('已添加成员。');
            }
            break;
          }
          case '3': {
            const member = await select('选择成员', members, memberLabel);
            if (!member) break;
            const model = await chooseModel('选择新的模型');
            if (model) {
              studio.bindModel(project.id, member.id, model.id);
              console.log('已更新模型绑定。');
            }
            break;
          }
          case '4': {
            const member = await select('选择要测试的成员', members, memberLabel);
            if (!member) break;
            const prompt = await ask('输入测试请求', '请描述你在这个项目里的第一项工作。');
            const result = await studio.testMember(project.id, member.id, prompt);
            const answer = result.answer.replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' || c === '\t' ? c : '�');
            console.log(`\n${answer}\n\n输入 Token：${result.input ?? '未知'}，输出 Token：${result.output ?? '未知'}，尝试：${result.attempts}。`);
            break;
          }
          case '5':
            for (const entry of studio.calls(project.id)) {
              console.log(`${entry.started_at} · ${entry.member_name} · ${entry.model_name} · ${entry.status === 'RUNNING' ? '未记录结束' : entry.status} · ${entry.attempts} 次${entry.error_message ? ` · ${entry.error_message}` : ''}`);
            }
            for (const row of studio.usage(project.id)) {
              console.log(`${row.model_name} · ${row.model} · ${row.calls} 次调用 · 输入 ${row.input_tokens ?? '未知'}（缺失 ${row.unknown_input}）/ 输出 ${row.output_tokens ?? '未知'}（缺失 ${row.unknown_output}） · 云端 API $0`);
            }
            break;
          default: console.log('请输入菜单中的编号。');
        }
      } catch (error) {
        if (error instanceof Exit) throw error;
        showError(error);
      }
    }
  }

  try {
    console.log('AI Studio · 第二阶段本地验证');
    for (;;) {
      console.log('\n1 新建项目  2 打开项目  3 模型设置  0 退出');
      try {
        switch (await ask('请选择', '0')) {
          case '0': return;
          case '1': {
            const name = await ask('项目名称');
            const goal = await ask('项目目标');
            const generalName = await ask('总负责人名称', '总负责人');
            const generalModel = await chooseModel('选择总负责人的模型');
            if (!generalModel) break;
            const reviewerName = await ask('独立审查人名称', '独立审查人');
            const reviewerModel = await chooseModel('选择审查人的模型');
            if (!reviewerModel) break;
            const project = studio.createProject({ name, goal, general: { name: generalName, modelId: generalModel.id }, reviewer: { name: reviewerName, modelId: reviewerModel.id } });
            await projectMenu(project);
            break;
          }
          case '2': {
            const project = await select('选择已有项目', studio.projects(), projectLabel);
            if (project) await projectMenu(project);
            break;
          }
          case '3': await manageModels(); break;
          default: console.log('请输入菜单中的编号。');
        }
      } catch (error) {
        if (error instanceof Exit) return;
        showError(error);
      }
    }
  } finally {
    input.close();
    studio.close();
  }
}

main().catch((error) => {
  showError(error);
  process.exitCode = 1;
});
