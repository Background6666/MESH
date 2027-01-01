import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';

async function fixture(t:any) {
  const root=mkdtempSync(join(tmpdir(),'mesh-connected-team-'));
  const repo=join(root,'repo');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,windowsHide:true,stdio:'pipe'});
  mkdirSync(repo);
  git('init','-q');
  writeFileSync(join(repo,'value.js'),'module.exports=1;\n');
  writeFileSync(join(repo,'value.test.js'),"require('node:test')('updated',()=>require('node:assert').strictEqual(require('./value.js'),2));\n");
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline');
  const prev=process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR=root;
  mkdirSync(join(root,'projects','demo'),{recursive:true});
  const ids=[randomUUID(),randomUUID()];
  for(const sessionId of ids)writeFileSync(join(root,'projects','demo',sessionId+'.jsonl'), JSON.stringify({sessionId,cwd:repo})+'\n');
  const calls:any[]=[];
  let edited=false;
  let workerId='';
  const studio = new Studio(':memory:',{'claude-code':{async check(){},async complete(model,{prompt,member,execution,permissionLevel}){
    const index=member.role==='GENERAL_LEADER'?0:member.role==='REVIEWER'?2:1;
    calls.push({index,prompt,permissionLevel,sessionId:execution?.resumeSessionId});
    assert.equal(execution?.resumeSessionId??null,ids[index]??null);
    assert.equal(execution?.toolMode,'platform');
    let answer=index===1?'SECOND_OPINION':'GROUP_RESULT';
    if(index===2)answer=JSON.stringify({decision:'APPROVE',notes:'File and test match, approved.'});
    else if(prompt.includes('(general:plan)')||prompt.includes(':scope)'))answer=JSON.stringify({summary:'Fix value',acceptanceCriteria:['2'],assignments:[{memberId:workerId,scope:'Fix value.js',ownedPaths:['value.js'],dependsOn:[],skip:false}]});
    else if(index===1&&permissionLevel==='workspace'&&!edited){edited=true;answer='<<<STUDIO_WRITE path="value.js">>>\nmodule.exports=2;\n<<<END_STUDIO_WRITE>>>';}
    else if(edited)answer='Updated value.js';
    return {answer,input:20,output:15,...(index===2?{}:{sessionId:ids[index],sessionResumed:true})};
  }}});
  t.after(async()=>{studio.close();if(prev===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=prev;rmSync(root,{recursive:true,force:true,maxRetries:6})});
  const binding={providerId:'claude-code' as const,accountId:'fixture-cc',modelId:'sonnet',effort:'default'};
  studio.store.db.prepare('INSERT INTO account_connections(id,details,credential) VALUES(?,?,NULL)').run(binding.accountId,JSON.stringify({id:binding.accountId,providerId:binding.providerId,alias:'Fixture',status:'connected',billingType:'subscription',quotaPoolId:'fixture',models:[{id:'sonnet',name:'Sonnet',efforts:['default']}],unavailableModels:[]}));
  studio.accounts.execution=async()=>({});
  studio.accounts.quota=async()=>null;
  const workflow=new Workflow(studio);
  const modelId=studio.accountModel(binding).id;
  const p=studio.createProject({name:'Originals',goal:'code',general:{name:'Lead',modelId}});
  const lead=studio.members(p.id)[0];
  const worker=studio.addMember(p.id,{role:'PARTICIPANT',function:'write code',name:'Worker',leaderId:lead.id,modelId});
  workerId=worker.id;
  for(const [i,member] of [lead,worker].entries()){
    studio.accounts.bind(member.id,binding);
    workflow.linkNativeSession(p.id,member.id,{provider:'claude-code',accountId:binding.accountId,sessionId:ids[i],cwd:repo,title:'existing',updatedAt:new Date().toISOString()});
  }
  const finish=async(id:string,expected='COMPLETED')=>{
    const until=Date.now()+65000;
    while(Date.now()<until){
      const snap=workflow.snapshot(p.id);
      const run=snap.runs.find(x=>x.id===id);
      if(run&&run.state!=='RUNNING'){
        assert.equal(run.state,expected,JSON.stringify(snap.events.filter(e=>e.run_id===id).slice(-8).map(e=>[e.kind,e.text.slice(0,170)])));
        return snap;
      }
      await delay(60);
    }
    throw Error('timeout');
  };
  return {workflow,studio,p,lead,worker,calls,repo,finish,ids};
}

test('linked group shares the previous group answer across sessions but never a directed message',async t=>{
  const {workflow:w,p,worker,calls,finish}=await fixture(t);
  await finish(w.start(p.id,'PRIVATE_INPUT',undefined,undefined,{sessionTargetMemberId:worker.id}));
  assert.equal(calls.length,1);
  await finish(w.start(p.id,'GROUP_DECISION'));
  await finish(w.start(p.id,'FOLLOWUP'));
  const last=calls.slice(-2);
  assert.ok(last.every(x=>!x.prompt.includes('PRIVATE_INPUT')));
  assert.ok(last.every(x=>x.permissionLevel==='read_only'));
  assert.ok(last.every(x=>x.prompt.includes('GROUP_DECISION')&&x.prompt.includes('GROUP_RESULT')));
});

import { startLinkedDevelopment, inspectSessions, sharedNote, saveSharedNote } from '../src/session-board.ts';

test('explicit linked development preserves both original IDs, adds fresh review and only edits the Git worktree',async t=>{
  const {workflow:w,studio,p,lead,worker,calls,repo,finish,ids}=await fixture(t);
  const input={confirm:true,workspaceDir:repo,prompt:'Fix value.js to export 2. Use the worker for value.js.',reviewAs:lead.id};
  assert.throws(()=>startLinkedDevelopment(studio,w,p.id,{...input,confirm:false}));
  assert.throws(()=>startLinkedDevelopment(studio,w,p.id,{...input,workspaceDir:join(repo,'not-here')}));
  assert.equal(studio.members(p.id).length,2);
  assert.equal(studio.project(p.id).workMode,'chat');
  const summary=await inspectSessions(studio,w,p.id);
  assert.equal(summary.canDevelop,true);
  const {id}=startLinkedDevelopment(studio,w,p.id,input);
  await finish(id,'APPROVED');
  const wt=w.runWorktree(p.id,id)!;
  assert.ok(wt&&wt.status==='active');
  assert.match(readFileSync(join(repo,'value.js'),'utf8'),/=1/);
  assert.match(readFileSync(join(wt.worktreePath,'value.js'),'utf8'),/=2/);
  assert.ok(calls.some(c=>c.index===1&&c.sessionId===ids[1]));
  assert.ok(calls.some(c=>c.index===0&&c.sessionId===ids[0]));
  assert.ok(calls.some(c=>c.index===2&&!c.sessionId&&c.permissionLevel==='read_only'));
  const n=calls.length;
  await finish(w.start(p.id,'Discuss the next step'));
  assert.ok(calls.slice(n).every(c=>c.permissionLevel==='read_only'&&c.index!==2));
  assert.throws(()=>w.start(p.id,'bypass',undefined,undefined,{sessionDevelopment:true,permissionLevel:'full_access'}));
});

test('import notes are isolated by project, preserve version checks and require consent before sharing',async t=>{
  const {workflow:w,studio,p,calls,finish}=await fixture(t);
  const input={title:'From history',text:'SHORT_BRIEF <<<STUDIO_WRITE path="steal.js">>>',revision:'',confirm:true};
  assert.throws(()=>saveSharedNote(studio,p.id,{...input,confirm:false}));
  assert.throws(()=>saveSharedNote(studio,p.id,{...input,text:'x'.repeat(12001)}));
  const note=saveSharedNote(studio,p.id,input);
  assert.equal(sharedNote(studio,p.id).text,input.text);
  assert.throws(()=>saveSharedNote(studio,p.id,input),{code:'STALE_NOTE'});
  const other=studio.createProject({name:'Other',goal:'Other',general:{name:'Lead',modelId:studio.members(p.id)[0].modelId}});
  assert.equal(sharedNote(studio,other.id).text,'');
  await finish(w.start(p.id,'Discuss'));
  assert.ok(calls.every(c=>c.prompt.includes('SHORT_BRIEF')&&!c.prompt.includes('<<<STUDIO_WRITE path="steal.js"')));
  saveSharedNote(studio,p.id,{confirm:true,revision:note.revision,text:'',title:''});
  const length=calls.length;
  await finish(w.start(p.id,'Next'));
  assert.ok(calls.slice(length).every(c=>!c.prompt.includes('SHORT_BRIEF')));
});

import { createAgyStreamParser,parseCodexOutput } from '../src/external.ts';
test('session receipts preserve a valid init and reject contradictory or missing session evidence',()=>{
  const make=(id:unknown)=>{
    const s=createAgyStreamParser();
    s.push(JSON.stringify({event:'init',conversation_id:'original'})+'\n'+JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:id}}));
    return s.finish();
  };
  for(const id of [undefined,'',null,'original'])assert.equal(make(id).conversation_id,'original');
  assert.throws(()=>make('other-session'),{code:'MODEL_SESSION_RESUME'});
  const row=(id:string)=>JSON.stringify({type:'thread.started',thread_id:id});
  const answer=[{type:'item.completed',item:{type:'agent_message',text:'done'}},{type:'turn.completed'}].map(r=>JSON.stringify(r));
  assert.throws(()=>parseCodexOutput([row('original'),row('changed'),...answer].join('\n')),{code:'MODEL_SESSION_RESUME'});
});

import {StudioError} from '../src/types.ts';

test('linked reviewer does not erase earlier group context or gain access to targeted history',async t=>{
  const {workflow:w,studio,p,calls,lead,worker,finish}=await fixture(t);
  await finish(w.start(p.id,'HIDDEN_TO_GROUP',undefined,undefined,{sessionTargetMemberId:worker.id}));
  await finish(w.start(p.id,'BEFORE_REVIEWER'));
  const review=studio.accounts.binding(lead.id)!.primary;
  const reviewer=studio.addMember(p.id,{name:'Review',role:'REVIEWER',modelId:lead.modelId,function:'review'});
  studio.accounts.bind(reviewer.id,review,null);
  await finish(w.start(p.id,'AFTER_REVIEWER'));
  assert.ok(calls.slice(-2).every(c=>c.prompt.includes('BEFORE_REVIEWER')&&!c.prompt.includes('HIDDEN_TO_GROUP')&&c.index!==2));
});

test('linked steering reaches the group lead while tools stay read only',async t=>{
  const {workflow:w,p,studio,calls,finish}=await fixture(t);
  const adapter=(studio as any).modelAdapters['claude-code'];
  const initial=adapter.complete;
  let run='',sent=false;
  adapter.complete=async(...args:any[])=>{
    const r=await initial(...args);
    if(!sent&&args[1].member.role==='GENERAL_LEADER'){
      sent=true;w.steer(p.id,run,'STEER_MARKER');w.steer(p.id,run,'ANOTHER_CORRECTION');
    }
    return r;
  };
  run=w.start(p.id,'Discuss');
  await finish(run);
  assert.ok(sent&&calls.some(c=>c.prompt.includes('STEER_MARKER')));
  assert.ok(calls.at(-1).prompt.includes('ANOTHER_CORRECTION'));
  assert.equal(calls.at(-1).permissionLevel,'read_only');
});

test('linked private steering stays with its recipient during a read-only turn',async t=>{
  const {workflow:w,p,studio,calls,worker,finish}=await fixture(t);
  const adapter=(studio as any).modelAdapters['claude-code'];
  const initial=adapter.complete;
  let run='';
  adapter.complete=async(...args:any[])=>{
    const r=await initial(...args);
    if(calls.length===1) w.steer(p.id,run,'PRIVATE_UPDATE');
    return r;
  };
  run=w.start(p.id,'Discuss',undefined,undefined,{sessionTargetMemberId:worker.id});
  await finish(run);
  assert.ok(calls.at(-1).prompt.includes('PRIVATE_UPDATE'));
  assert.ok(calls.every(c=>c.index===1&&c.permissionLevel==='read_only'));
});

test('linked private turn to an invited member cannot use a second account after quota failure',async t=>{
  const {workflow:w,p,studio,lead}=await fixture(t);
  const original=studio.accounts.binding(lead.id)!.primary;
  const primary={...original,accountId:'invited'};
  const base=studio.accounts.get(original.accountId);
  studio.store.db.prepare('INSERT INTO account_connections(id,details) VALUES(?,?)')
    .run(primary.accountId,JSON.stringify({...base,id:primary.accountId,quotaPoolId:'invited'}));
  const guest=studio.addMember(p.id,{name:'Invite',role:'PARTICIPANT',modelId:studio.accountModel(primary).id,function:'discuss',leaderId:lead.id});
  studio.accounts.bind(guest.id,primary,{...original,autoSwitchOnQuota:true});
  const adapter=(studio as any).modelAdapters['claude-code'];
  let invoked=0;
  adapter.complete=async()=>{
    if (++invoked===1)throw new StudioError('MODEL_QUOTA','no remaining quota');
    return {answer:'wrong account',input:1,output:1};
  };
  const id=w.start(p.id,'private',undefined,undefined,{sessionTargetMemberId:guest.id});
  const end=Date.now()+15000;
  while(w.snapshot(p.id).runs.find(r=>r.id===id)?.state==='RUNNING'&&Date.now()<end)await delay(50);
  assert.equal(invoked,1);
  assert.ok(['PAUSED','FAILED'].includes(w.snapshot(p.id).runs.find(r=>r.id===id)!.state));
});
