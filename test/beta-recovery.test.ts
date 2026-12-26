import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';

async function scenario(change: 'restart' | 'rule' | 'tool' | 'workspace' | 'file' | 'same-file' | 'short' | 'atomic' | 'clock') {
  const dir=mkdtempSync(join(tmpdir(),'mesh-carry-'));
  const file=join(dir,'studio.db'), repo=join(dir,'src');
  mkdirSync(repo);
  writeFileSync(join(repo,'plan.txt'),'first version');
  const calls:string[]=[];
  const adapter={async check(){},async complete(_model:unknown, ctx:{prompt:string}){
    calls.push(ctx.prompt);
    if (calls.length===1) return {answer:change==='tool'?'<<<STUDIO_READ path="plan.txt">>>':'只读初稿 A，不包含任何工具请求。',input:23500,output:5996};
    return {answer:'新指令 B',input:50,output:17};
  }};
  const open=()=>new Studio(file,{ollama:adapter},{root:dir});
  let s=open();
  try {
    const model=s.saveOllama({name:'Offline',model:'fixture',port:11434,temperature:0,maxOutput:4096,timeoutMs:1500});
    const bound=['file','same-file','workspace'].includes(change);
    const p=s.createProject({name:'本地复测',goal:'只读核对',general:{name:'负责人',modelId:model.id},
      ...(bound?{workspaceDir:repo,workMode:'work' as const}:{})});
    let w=new Workflow(s);
    // Read the WAL from a second connection at the exact moment the metering
    // transaction returns, before Workflow can write any later checkpoints.
    let savedAtSettlement=false;
    if(change==='atomic'){
      const run=s.testMember.bind(s);
      s.testMember=async (...args:Parameters<Studio['testMember']>)=>{
        const res=await run(...args);
        const observer=new DatabaseSync(file,{readOnly:true});
        try{
          const record=observer.prepare("SELECT state_json FROM studio_checkpoints WHERE run_id=?").get(id);
          savedAtSettlement=JSON.parse(String(record?.state_json)).heldReadonlyReply?.callId===res.callId;
        }finally{observer.close();}
        return res;
      };
    }
    const id=w.start(p.id,'简述 plan.txt 的目的。',undefined,undefined,{customTokenBudget:22700,permissionLevel:change==='workspace'?'workspace':'read_only',executionMode:'fast_direct',budgetTier:'lean',deadlineMinutes:change==='clock'?2:undefined});
    const done=async()=>{
      for(let i=0;i<300;i++){
        const snap=w.snapshot(p.id);
        const row=snap.runs.find(r=>r.id===id)!;
        if(row.state!=='RUNNING')return {snap,row};
        await sleep(20);
      }
      throw Error('timeout');
    };
    const first=await done();
    assert.equal(first.snap.checkpoints[id].pauseKind,'BUDGET');
    assert.equal(first.row.state,'PAUSED');
    assert.equal(first.snap.runMeta[id].tokenBudget?.effectiveSpentTotal,29496);
    assert.ok(!first.snap.events.some(e=>e.kind==='FINAL_REPLY'));
    if(change==='atomic')assert.ok(savedAtSettlement,'settlement returned without the already paid answer');
    s.close();s=open();w=new Workflow(s);
    if(change==='clock')await sleep(1100);
    if(change==='rule')w.addProjectRule(p.id,'此次请按新规则处理。');
    if(change==='file')writeFileSync(join(repo,'plan.txt'),'other version');
    await w.resume(p.id,id,undefined,{extraTokens:change==='short'?1:19500});
    const end=await done();
    if(change==='short'){
      assert.equal(end.row.state,'PAUSED');
      assert.equal(calls.length,1);
      return;
    }
    assert.equal(end.row.state,'COMPLETED',JSON.stringify(end.snap.events.slice(-3)));
    const replay=['restart','same-file','atomic','clock'].includes(change);
    assert.equal(calls.length,replay?1:2,'a valid answer should not be bought twice');
    assert.equal(end.snap.runMeta[id].tokenBudget?.effectiveSpentTotal,replay?29496:29563);
    assert.ok(end.snap.events.some(e=>e.kind==='FINAL_REPLY'&&e.text.includes(replay?'初稿 A':'新指令 B')));
    assert.equal(end.snap.events.filter(e=>e.kind==='READ_REPLY_REUSED').length,replay?1:0);
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
}
for(const c of ['restart','same-file','file','rule','tool','workspace','short','atomic','clock'] as const){
  test('read-only budget recovery: '+c,()=>scenario(c));
}
