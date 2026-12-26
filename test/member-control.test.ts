import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StudioError } from '../src/types.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { runCli } from '../src/external.ts';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import type { ModelAdapter } from '../src/models.ts';

async function until(f: () => boolean) {
  for (let n=0;n<1400;n++) { if (f()) return; await wait(10); }
  assert.fail('waited for ' + f);
}

function setup(concurrency=2, ignoreAbort=false, failHandoff=false) {
  const calls: {id:string; prompt:string; signal?:AbortSignal}[]=[];
  let unblock=()=>{};
  const hold=new Promise<void>(resolve=>{unblock=resolve;});
  const adapter:ModelAdapter = {
    async check(){},
    async complete(_, {member, prompt, execution}) {
      const signal=execution?.signal;
      calls.push({id:member.id,prompt,signal});
      if (member.name==='Alpha' && calls.filter(c=>c.id===member.id).length===1) {
        if (ignoreAbort) await hold;
        else await Promise.race([hold,new Promise<void>(resolve=>signal?.addEventListener('abort',()=>resolve(),{once:true}))]);
        return {answer:'STALE-ALPHA',input:4,output:3};
      }
      if (failHandoff && member.name==='Beta' && prompt.includes('【岗位接替】')) throw new StudioError('MODEL_RESPONSE','接替失败');
      const answer=member.role==='REVIEWER'?JSON.stringify({decision:'APPROVE',notes:'已复核'}):member.name+'-report';
      return {answer,input:4,output:3};
    },
  };
  const studio=new Studio(':memory:',{codex:adapter});
  const workflow=new Workflow(studio,{maxConcurrency:concurrency});
  const modelId=studio.saveExternal('codex','gpt-6-luna','Control test').id;
  const p=studio.createProject({name:'本地复核',goal:'并行分析和独立审查',general:{name:'Boss',modelId},reviewer:{name:'Reviewer',modelId}});
  const lead=studio.addMember(p.id,{name:'Lead',modelId,role:'LEADER',function:'协调'});
  const [a,b]=['Alpha','Beta'].map(name=>studio.addMember(p.id,{name,modelId,leaderId:lead.id,role:'PARTICIPANT',function:'分析'+name}));
  const run=workflow.start(p.id,'两个成员分别并行分析，汇总实际结论。',undefined,{executionMode:'team'});
  const change=(action:string,member=a.id,replacementId?:string,note?:string)=>workflow.controlMember(p.id,run,member,{action,replacementId,note});
  const info=()=>workflow.supervision(p.id,run);
  const snap=()=>workflow.snapshot(p.id);
  const done=()=>snap().runs[0].state!=='RUNNING';
  const started=()=>calls.some(c=>c.id===a.id);
  const close=async()=>{unblock();if(!done()) workflow.stop(p.id,run); await until(()=>!workflow.isRunActive(run));studio.close();};
  return {a,b,lead,p,studio,workflow,run,calls,change,info,snap,done,started,close,unblock};
}

test('member pause aborts its attempt, frees the only slot, resumes with warning, and never submits stale output',async()=>{
  const x=setup(1);
  try {
    await until(x.started);
    x.change('pause');
    assert.equal(x.calls.find(c=>c.id===x.a.id)?.signal?.aborted,true);
    await until(()=>x.calls.some(c=>c.id===x.b.id));
    assert.equal(x.info().members.find(m=>m.id===x.a.id)?.mode,'paused');
    assert.equal(x.done(),false);
    x.change('warn',x.a.id,undefined,'核对事实后再报告');
    x.change('resume');
    await until(x.done);
    assert.equal(x.snap().runs[0].state,'APPROVED');
    const attempts=x.calls.filter(c=>c.id===x.a.id);
    assert.equal(attempts.length,2);
    assert.match(attempts[1].prompt,/核对事实后再报告/);
    assert.ok(!x.calls.some(c=>c.prompt.includes('STALE-ALPHA')));
  }finally{await x.close();}
});

for (const action of ['fire','replace']) test(action+' aborts a single worker, fences late output and delegates once',async()=>{
  const x=setup(2,true);
  try {
    await until(x.started);
    assert.throws(()=>x.change('fire',x.lead.id));
    assert.throws(()=>x.change('replace',x.a.id,x.a.id));
    assert.throws(()=>x.workflow.controlMember('other',x.run,x.a.id,{action}));
    x.change(action,x.a.id,action==='replace'?x.b.id:undefined);
    assert.ok(x.calls.find(c=>c.id===x.a.id)?.signal?.aborted);
    assert.throws(()=>x.change('resume'));
    assert.equal(x.info().members.find(m=>m.id===x.a.id)?.stopping,true);
    x.unblock();
    await until(x.done);
    assert.equal(x.snap().runs[0].state,'APPROVED');
    assert.equal(x.calls.filter(c=>c.id===x.a.id).length,1);
    const key='worker:'+x.a.id+':work';
    assert.equal(x.calls.filter(c=>c.id===(action==='replace'?x.b.id:x.lead.id)&&c.prompt.includes('('+key+')')).length,1);
    assert.ok(!x.calls.some(c=>c.prompt.includes('STALE-ALPHA')));
    const cancelled=x.studio.calls(x.p.id).find(c=>c.member_id===x.a.id);
    assert.equal(cancelled?.error_code,'RUN_STOPPED');
    assert.equal(cancelled?.input_tokens,4);
    assert.ok(x.calls.some(c=>c.prompt.includes('成员执行记录') && c.prompt.includes('Alpha')));
    assert.throws(()=>x.change('pause',x.b.id));
    assert.equal(x.info().members.find(m=>m.id===x.a.id)?.mode,action==='fire'?'fired':'replaced');
  } finally {await x.close();}
});

test('stopping a run wakes paused members without sending any further work',async()=>{
  const x=setup(1);
  try {
    await until(x.started);
    x.change('pause');
    await until(()=>x.calls.some(c=>c.id===x.b.id));
    x.workflow.stop(x.p.id,x.run);
    await until(x.done);
    assert.equal(x.calls.filter(c=>c.id===x.a.id).length,1);
    assert.notEqual(x.snap().runs[0].state,'APPROVED');
  } finally {await x.close();}
});

test('cancelled local CLI has exited before another member can take over',async()=>{
  const controller=new AbortController();
  let pid=0;
  await assert.rejects(runCli('codex',process.execPath,['-e','console.log(process.pid);setInterval(()=>{},5000)'],process.cwd(),15000,'',undefined,controller.signal,{
    stdout:chunk=>{pid=Number(chunk.trim());controller.abort();}
  }),{code:'RUN_STOPPED'});
  assert.ok(pid>0);
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

test('a failing hand-picked successor is charged once and failover records the real executor',async()=>{
  const x=setup(2,true,true);
  try {
    await until(x.started);
    x.change('replace',x.a.id,x.b.id);
    x.unblock();
    await until(x.done);
    const key='worker:'+x.a.id+':work';
    const actual=x.calls.filter(c=>c.id===x.b.id && c.prompt.includes('('+key+')'));
    const log=x.studio.store.db.prepare("SELECT from_member_id,to_member_id FROM studio_handoffs WHERE run_id=? AND task_key=?").all(x.run,key);
    assert.ok(log.length>0,JSON.stringify(log));
    assert.equal(log[0].from_member_id,x.b.id,JSON.stringify(log));
    assert.ok(log.every(h=>h.to_member_id!==x.b.id));
    assert.equal(actual.length,1);
  } finally {await x.close();}
});

test('replacing a worker must not swallow finishStep failure during cancellation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mesh-cancel-snapshot-'));
  const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,windowsHide:true});
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base','--allow-empty');
  let signal: AbortSignal | undefined;
  let injected=0;
  const delegated:string[]=[];
  const adapter:ModelAdapter={
    async check(){},
    async complete(_, {member,prompt,execution}) {
      if (prompt.includes('【岗位接替】')) delegated.push(member.name);
      if (member.name==='Alpha') {
        signal=execution?.signal;
        await new Promise<void>(resolve=>signal?.addEventListener('abort',()=>resolve(),{once:true}));
        return {answer:'STALE-ALPHA',input:4,output:3};
      }
      return {answer:member.role==='REVIEWER'?'{"decision":"APPROVE","notes":"已核验"}':member.name+'-report',input:4,output:3};
    }
  };
  const studio=new Studio(':memory:',{codex:adapter});
  const workflow=new Workflow(studio,{maxConcurrency:1});
  const modelId=studio.saveExternal('codex','gpt-6-luna','Snapshot test').id;
  const p=studio.createProject({name:'取消快照',goal:'并行分析',workspaceDir:dir,workMode:'work',general:{name:'Boss',modelId},reviewer:{name:'Reviewer',modelId}});
  const lead=studio.addMember(p.id,{name:'Lead',modelId,role:'LEADER',function:'协调'});
  const [a,b]=['Alpha','Beta'].map(name=>studio.addMember(p.id,{name,modelId,leaderId:lead.id,role:'PARTICIPANT',function:'分析'+name}));
  const snapshots=workflow['snapshots'];
  const finish=snapshots.finishStep.bind(snapshots);
  snapshots.finishStep=async handle=>{
    if (handle?.memberId===a.id && signal?.aborted) {
      injected++;
      throw new Error('fixture: failed to persist cancelled step');
    }
    return finish(handle);
  };
  const run=workflow.start(p.id,'两个成员分别并行分析，汇总实际结论。',undefined,{executionMode:'team',autoWorktree:false,permissionLevel:'workspace',toolMode:'platform'});
  try {
    await until(()=>!!signal || !workflow.isRunActive(run));
    assert.ok(signal,'Alpha must be running when replaced');
    workflow.controlMember(p.id,run,a.id,{action:'replace',replacementId:b.id});
    assert.ok(signal.aborted);
    await until(()=>!workflow.isRunActive(run));
    assert.equal(injected,1);
    assert.deepEqual(delegated,[]);
    assert.equal(workflow.snapshot(p.id).runs[0].state,'PAUSED');
    assert.ok(workflow.snapshot(p.id).events.some(e=>e.kind==='PROJECT_PAUSED' && e.text.includes('快照')));
  } finally {
    if(workflow.isRunActive(run)) workflow.stop(p.id,run);
    await until(()=>!workflow.isRunActive(run));
    studio.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
