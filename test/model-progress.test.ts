import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelProgress } from '../src/model-progress.ts';
import { Studio } from '../src/studio.ts';
import { StudioError } from '../src/types.ts';
import { Workflow } from '../src/workflow.ts';
import { buildDiagnosticExport } from '../src/diagnostic-export.ts';
import { extractProjectBlockers } from '../src/mobile-bridge.ts';

test('模型进度区分未知、推理、输出、长时间静默和中断，忽略重复计数与前一次的迟到事件', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE calls(id TEXT PRIMARY KEY,project_id TEXT,member_id TEXT,provider TEXT); INSERT INTO calls VALUES ('c','p','m','codex')");
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const store=new ModelProgress(db);
  const first=store.start('p','r','c','m','codex',1);
  const read=()=>store.forRun('p','r')[0];
  assert.equal(read().status,'waiting');
  assert.equal(read().answerChars,null);
  assert.deepEqual(store.forRun('another','r'),[]);
  assert.deepEqual(store.forRun('p','another'),[]);
  now+=180000;
  assert.equal(read().status,'quiet');
  first.report({kind:'activity'});
  assert.equal(read().status,'waiting');
  first.report({kind:'reasoning'});
  assert.equal(read().status,'reasoning');
  assert.equal(read().answerChars,null);
  now+=15000;
  assert.equal(read().status,'waiting');
  first.report({kind:'answer',chars:3});
  assert.equal(read().status,'generating');
  const last=now;
  now+=180000;
  for (const chars of [-1,NaN,1,3,Infinity]) first.report({kind:'answer',chars});
  assert.equal(read().lastActivityAt,last);
  assert.equal(read().status,'quiet');
  first.report({kind:'tokens',tokens:2});
  assert.equal(read().status,'generating');
  first.finish('MODEL_TIMEOUT');
  assert.equal(read().status,'failed');
  const stop=new AbortController();
  const second=store.start('p','r','c','m','codex',2,stop.signal);
  first.report({kind:'answer',chars:999});
  first.finish('bad');
  assert.equal(read().answerChars,null);
  assert.equal(store.forRun('p','r')[1].errorCode,'MODEL_TIMEOUT');
  second.report({kind:'answer',chars:5});
  assert.equal(new ModelProgress(db).forRun('p','r')[0].status,'interrupted');
  stop.abort();
  second.report({kind:'answer',chars:99});
  second.finish(undefined,'untrusted late result');
  assert.equal(read().status,'stopped');
  assert.equal(read().answerChars,5);
  assert.equal(new ModelProgress(db).forRun('p','r')[0].status,'stopped');
});

test('手机告警仅在缺少新模型活动时标疑似停滞',()=>{
  const now = Date.now();
  const snap = {project:{id:'p',name:'p'},runs:[{id:'r',state:'RUNNING',started:new Date(now-400000).toISOString()}],
    approvals:[],events:[],runMeta:{r:{modelProgress:[{startedAt:now-400000,lastActivityAt:now-3000,finishedAt:null}]}}};
  assert.equal(extractProjectBlockers(snap,{now}).some(x=>x.kind==='stalled'),false);
  const stalled = extractProjectBlockers(snap,{now:now+200000}).find(x=>x.kind==='stalled');
  assert.match(stalled?.title ?? '',/疑似/);
});

test('同一轮重试保留首错，快照可见增长，导出只含计数和匿名时间，额度拒绝不重复扣费',async()=>{
  let tries=0;
  const gate=Promise.withResolvers<void>();
  const studio=new Studio(':memory:',{'claude-code':{async check(){},async complete(_model,{execution}){
    tries++;
    if(tries===1) throw new StudioError('MODEL_BUSY','PRIVATE-temporary');
    if(tries===3) throw new StudioError('MODEL_CREDITS_REQUIRED','PRIVATE-fable');
    execution?.onProgress?.({kind:'answer',chars:2});
    await gate.promise;
    return {answer:'PRIVATE-reply',input:4,output:3};
  }}});
  const workflow=new Workflow(studio);
  try {
    const model=studio.saveExternal('claude-code','fixture','Offline');
    const p=studio.createProject({name:'PRIVATE-project',goal:'offline',workMode:'chat',general:{name:'PRIVATE-name',modelId:model.id}});
    const start=(task:string)=>workflow.start(p.id,task,undefined,undefined,
      {executionMode:'fast_direct',toolMode:'platform',permissionLevel:'read_only',disallowPayg:true});
    const wait=async(check:()=>boolean)=>{
      const end=Date.now()+15000;
      while(!check() && Date.now()<end) await delay(40);
      assert.ok(check());
    };
    const run=start('PRIVATE-test');
    await wait(()=>tries===2);
    const rows=workflow.snapshot(p.id).runMeta[run].modelProgress;
    assert.deepEqual(rows.map(r=>[r.attempt,r.status,r.answerChars,r.errorCode]),[[2,'generating',2,null],[1,'failed',null,'MODEL_BUSY']]);
    gate.resolve();
    const done=(id:string)=>workflow.snapshot(p.id).runs.find(r=>r.id===id)?.state!=='RUNNING';
    await wait(()=>done(run));
    const receipt=buildDiagnosticExport(studio,p.id,run);
    const calls=receipt.runs[0].calls;
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].progress.map(x=>[x.attempt,x.errorCode,x.chars]),[[1,'MODEL_BUSY',null],[2,null,13]]);
    assert.doesNotMatch(JSON.stringify(receipt),/PRIVATE/);
    const next=start('PRIVATE-different');
    await wait(()=>done(next));
    assert.equal(tries,3);
    const failure=buildDiagnosticExport(studio,p.id,next).runs[0].calls[0].progress[0];
    assert.equal(failure.status,'failed');
    assert.equal(failure.errorCode,'MODEL_CREDITS_REQUIRED');
  } finally {gate.resolve();studio.close();}
});

test('AGY local write is a separate weak signal, never a generated answer or reason to retry',t=>{
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE calls(id TEXT PRIMARY KEY,project_id TEXT,member_id TEXT,provider TEXT); INSERT INTO calls VALUES ('c','p','m','antigravity')");
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const store=new ModelProgress(db);
  const tx=store.start('p','r','c','m','antigravity',1);
  const read=()=>store.forRun('p','r')[0];
  now+=1000;
  tx.report({kind:'client_write'});
  assert.equal(read().status,'client');
  assert.equal(read().lastClientAt,now);
  assert.equal(read().lastOutputAt,null);
  assert.equal(read().lastReasoningAt,undefined);
  assert.equal(read().answerChars,null);
  assert.equal(read().outputTokens,null);
  now+=15000;
  assert.equal(read().status,'waiting');
  tx.report({kind:'answer',chars:2});
  now+=4000;tx.report({kind:'client_write'});
  assert.equal(read().status,'generating');
  now+=181000;
  assert.equal(read().status,'quiet');
  tx.report({kind:'client_write'});
  assert.equal(read().status,'quiet');
  assert.notEqual(read().lastClientAt,read().lastActivityAt);
  const last=read().lastClientAt;
  tx.finish('RUN_STOPPED');
  tx.report({kind:'client_write'});
  assert.equal(new ModelProgress(db).forRun('p','r')[0].lastClientAt,last);
  assert.equal(read().status,'stopped');
});

test('10-minute read-only one-shot gets the remaining-time reminder on the very first turn and records preparation separately',async()=>{
  let observed='';
  const studio=new Studio(':memory:',{antigravity:{async check(){},async complete(_m,{prompt}){
    observed=prompt; return {answer:'Simplified receipt',input:3,output:2};
  }}});
  const workflow=new Workflow(studio);
  try {
    const m=studio.saveExternal('antigravity','signal-fixture','Offline');
    const p=studio.createProject({name:'Deadline',goal:'offline',workMode:'chat',general:{name:'Coordinator',modelId:m.id}});
    const id=workflow.start(p.id,'PRIVATE-TASK-CONTENT',undefined,undefined,
      {executionMode:'fast_direct',toolMode:'platform',permissionLevel:'read_only',deadlineAt:new Date(Date.now()+600000).toISOString(),disallowPayg:true});
    const start=Date.now();
    while(workflow.snapshot(p.id).runs[0].state==='RUNNING'&&Date.now()-start<12000)await delay(25);
    assert.equal(workflow.snapshot(p.id).runs[0].state,'COMPLETED');
    assert.ok(observed.includes('PRIVATE-TASK-CONTENT'));
    assert.match(observed,/运行截止提醒.*剩余时间约 (9|10) 分/);
    const diag=buildDiagnosticExport(studio,p.id,id).runs[0];
    const setup=diag.events.find(e=>e.kind==='CONTEXT_READY');
    assert.ok(setup && typeof setup.skillsMs==='number' && setup.skillsMs>=0);
    assert.ok(typeof setup.contextMs==='number' && setup.contextMs>=setup.skillsMs);
    assert.doesNotMatch(JSON.stringify(diag),/PRIVATE-TASK/);
  } finally {studio.close();}
});

test('skill context skips unused third-party bodies but still checks trust, explicit names, and duplicate shadowing',async t=>{
  const { Skills }=await import('../src/skills.ts');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {mkdirSync,mkdtempSync,rmSync,writeFileSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'mesh-skill-context-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const create=(folder:string,name:string,trust:string,body:string)=>{
    const path=join(root,'lib',folder,name);
    mkdirSync(path,{recursive:true});
    writeFileSync(join(path,'SKILL.md'),'---\nname: '+name+'\ndescription: example\n---\n'+body);
    writeFileSync(join(path,'MESH-SOURCE.json'),JSON.stringify({trust}));
    return path;
  };
  const first=create('a','shared-guide','trusted','first');
  const second=create('b','shared-guide','unreviewed','second');
  const one=create('a','one-guide','unreviewed','marker');
  const sk=new Skills(join(root,'global'),join(root,'lib'));
  assert.equal(sk.context('one guide shared guide'),'');
  assert.match(sk.context('/shared-guide'),/second/);
  assert.match(sk.context('/one-guide'),/marker/);
  writeFileSync(join(one,'MESH-SOURCE.json'),'{"trust":"trusted"}');
  assert.match(sk.context('one guide'),/marker/);
  writeFileSync(join(one,'MESH-SOURCE.json'),'{"trust":"unreviewed"}');
  assert.equal(sk.context('one guide'),'');
  writeFileSync(join(second,'SKILL.md'),'invalid');
  assert.ok(first && sk.context('shared guide').includes('first'));
});

test('AGY observer follows only this new session, never old, switched, replaced or stopped files',async t=>{
  const {agyWriteObserver}=await import('../src/agy-activity.ts');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {mkdirSync,mkdtempSync,rmSync,writeFileSync,appendFileSync,renameSync}=await import('node:fs');
  const home=mkdtempSync(join(tmpdir(),'mesh-agy-signals-'));
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:3}));
  const dir=join(home,'.gemini','antigravity-cli','conversations');
  mkdirSync(dir,{recursive:true});
  const id='11111111-2222-4333-8444-555555555555';
  const file=join(dir,id+'.db');
  const other=join(dir,'aaaa1111-bbbb-4ccc-aaaa-0123456789ab.db');
  writeFileSync(file,'a');writeFileSync(other,'b');
  let now=Date.now()+60000;
  t.mock.method(Date,'now',()=>now);
  let count=0;
  const watch=async (key:string,signal?:AbortSignal)=>{
    const o=agyWriteObserver(()=>{count++;},signal,home);
    t.after(o.close);o.observe('init',key);await o.sample();return o;
  };
  const old=await watch(id);
  appendFileSync(file,'b');await old.sample();
  now-=120000;
  const ctrl=new AbortController();
  const active=await watch(id,ctrl.signal);
  appendFileSync(other,'c');await active.sample();
  writeFileSync(file+'-wal','a');await active.sample();
  assert.equal(count,0);
  appendFileSync(file+'-wal','b');await active.sample();
  appendFileSync(file,'d');await active.sample();await active.sample();
  assert.equal(count,2);
  ctrl.abort();
  const switched=await watch(id);switched.observe('step_update','other-session');
  const stopped=await watch(id);stopped.observe('result',id);
  assert.equal(await stopped.ownsSession(id),true);
  const invalid=await watch('../'+id);
  const replaced=await watch(id);renameSync(file,file+'.old');writeFileSync(file,'new');
  await replaced.sample();replaced.observe('result',id);
  assert.equal(await stopped.ownsSession(id),false);
  assert.equal(await replaced.ownsSession(id),false);
  appendFileSync(file+'-wal','c');appendFileSync(file,'d');
  for(const o of [active,switched,stopped,invalid,replaced,old])await o.sample();
  assert.equal(count,2);
});

test('v32 model progress migrates in place, other providers cannot set an AGY session timestamp',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE calls(id TEXT PRIMARY KEY,project_id TEXT,member_id TEXT,provider TEXT);
    INSERT INTO calls VALUES('c','p','m','codex');
    CREATE TABLE studio_model_progress(call_id TEXT,attempt INTEGER,run_id TEXT,started_ms INTEGER,
      activity_ms INTEGER,output_ms INTEGER,chars INTEGER,tokens INTEGER,finished_ms INTEGER,error_code TEXT,PRIMARY KEY(call_id,attempt)) STRICT;
    INSERT INTO studio_model_progress VALUES('c',1,'r',10,20,20,42,8,21,NULL);`);
  const store=new ModelProgress(db);
  const [old]=store.forRun('p','r');
  assert.equal(old.answerChars,42);assert.equal(old.lastClientAt,null);
  const tx=store.start('p','r','c','m','codex',2);
  tx.report({kind:'client_write'});tx.finish();
  const rows=new ModelProgress(db).forRun('p','r');
  assert.equal(rows.length,2);assert.equal(rows[0].lastClientAt,null);
  assert.equal(rows[1].answerChars,42);
});
