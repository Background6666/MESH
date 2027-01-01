import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { Studio } from '../src/studio.ts';
import { StudioError } from '../src/types.ts';
import { Workflow } from '../src/workflow.ts';
import { estimateCallCost } from '../src/budget.ts';

import test from 'node:test';
import assert from 'node:assert/strict';
import { HarnessRuntime, sandboxVersionLabel } from '../src/agent-harness.ts';
import { combineAcpRoutes, describeAcp, guardAcp } from '../src/harness-readiness.ts';
import type { AcpHarnessRoute } from '../src/harness-route.ts';

const dsh = 'deepseek-harness';
const spec = { path: '/opt/mesh-probe/deepseek-harness', platform: 'linux', sha256: 'a'.repeat(64),
  version: 'dsh 0.4.0-rc.1', rootOwned: true, manifest: { args: ['--profile', 'acp'], sha256: 'b'.repeat(64) } };
const finger = 'e'.repeat(64);
function isolated(state: 'not_installed' | 'manifest' | 'not_signed_in' | 'needs_probe' | 'read_only' | 'execute') {
  return new HarnessRuntime({transport: { runnerHash:'runner',
    call: async () => ({ok:true,runner:'runner',fingerprint:finger,agents: state==='not_installed' ? {} :
      {[dsh]: state === 'manifest' ? {...spec,manifest:null}:spec},signedInBy:{[dsh]:state!=='not_signed_in'}}),
    stream: () => { throw Error('unexpected session'); } },
    evidence: () => state==='needs_probe' ? null : ({ checkedAt: Date.now(), sandboxVersion:sandboxVersionLabel(finger),
      agent:{platform:'linux',version:spec.version,hash:spec.sha256},
      probes:['read_inside','read_outside','write_outside','command','network','approval','write_inside'].map(id=>({
        id, outcome:id==='write_inside' && state==='read_only'?'failed':'passed'})) }) });
}
test('DSH 可列目录时仍报告实际的隔离缺项，且不会使用宿主执行或花额度',async()=>{
  let hostCalls=0, modelCalls=0;
  const host:AcpHarnessRoute={availability:async()=>({state:'needs_probe',level:'read_only',reason:'Windows 已连接'}),
    catalog:async()=>{hostCalls++;return {models:[{id:'deepseek-account/deepseek-flash',name:'flash'}],currentModelId:null,agentName:'DSH'};},
    run:async()=>{modelCalls++;throw Error('unexpected host run');}};
  for(const stage of ['not_installed','manifest','not_signed_in','needs_probe','sandbox'] as const){
    const route=combineAcpRoutes(stage==='sandbox'?null:isolated(stage).acpRoute(),host,()=>false);
    assert.equal((await route.catalog(dsh)).models[0].id,'deepseek-account/deepseek-flash');
    const info=await route.availability(dsh);
    assert.equal(info.state,stage);
    const report=describeAcp(dsh, info,true);
    assert.equal(report.runtimeLevel,'refused');
    assert.equal(report.hostCatalogAvailable,true);
    assert.equal(report.canReadOnly,false);
    assert.equal(report.canWriteBack,false);
    assert.equal(report.allowedWhenPaygDisabled,false);
    assert.ok(report.nextAction && report.runtimeReason.includes('MESH-Probe'));
    await assert.rejects(route.run(dsh,{model:'deepseek-account/deepseek-flash',system:'',prompt:'test',timeoutMs:3000,workDir:null,writeBack:false}),{code:'HARNESS_DENIED'});
    const gate=guardAcp(async()=>{throw Object.assign(new Error('old'),{code:'AGENT_UNVERIFIED'})},async()=>info,()=>true);
    await assert.rejects(gate(dsh,'read_only'),(e:any)=>e.code==='AGENT_UNVERIFIED' && e.meta.stage===stage && e.message.includes(report.nextAction));
  }
  assert.equal(hostCalls,5);
  assert.equal(modelCalls,0);
});
test('DSH 只读证据能显示只读就绪，执行仍须完整证据，旧失败不能被页面状态覆盖',async()=>{
  for(const level of ['read_only','execute'] as const){
    const runtime=isolated(level);
    const info=describeAcp(dsh,await runtime.availability(dsh),true);
    assert.equal(info.runtimeState,'ready');
    assert.equal(info.runtimeLevel,level);
    assert.equal(info.canReadOnly,true);
    assert.equal(info.canRunWithoutPayg,false);
    assert.equal(info.canWriteBack,level==='execute');
    if(level==='read_only') await assert.rejects(runtime.grant(dsh,'execute'),{code:'HARNESS_DENIED'});
    const gate=guardAcp(async()=>{throw Object.assign(new Error('rejected by inventory'),{code:'AGENT_UNVERIFIED'})},async()=>runtime.availability(dsh),()=>true);
    await assert.rejects(gate(dsh,'read_only'),/rejected by inventory/);
  }
});

test('DSH 旧订阅记录和未绑定的单人只读任务都在计费检查时停止，目录仍可读，不会新增运行或改写凭据', t=>{
  let calls=0;
  const studio=new Studio(':memory:', { [dsh]:{async check(){},async complete(){calls++;throw Error('unexpected paid call');}} });
  t.after(()=>studio.close());
  const workflow=new Workflow(studio);
  const {binding,saved,db,modelId,project,member}=fixture(studio);
  assert.equal(studio.accounts.get(binding.accountId).billingType,'payg');
  assert.equal(studio.accounts.list().find(a=>a.id===binding.accountId)?.billingType,'payg');
  const billing=estimateCallCost(dsh,modelId,1000,500);
  assert.equal(billing.billingType,'api');
  assert.ok(billing.costUsd>0);
  for(const bound of [false,true]){
    if(bound) studio.accounts.bind(member.id,binding);
    assert.throws(()=>workflow.start(project.id,'写一段 JS',undefined,undefined,{disallowPayg:true,permissionLevel:'read_only',executionMode:'fast_direct',toolMode:'platform'}),
      (e:any)=>e.code==='PAYG_CONFIRM_REQUIRED'&&e.meta.provider===dsh&&e.meta.stage==='billing'&&e.message.includes('余额'));
  }
  assert.equal(db.prepare('SELECT details FROM account_connections WHERE id=?').get(binding.accountId)?.details,saved);
  assert.equal(db.prepare('SELECT count(*) n FROM studio_runs').get()?.n,0);
  assert.equal(calls,0);
});

function fixture(studio: Studio) {
  const modelId='deepseek-account/deepseek-flash';
  const binding={accountId:'legacy-dsh',providerId:dsh,modelId,effort:'default'} as const;
  const saved=JSON.stringify({id:binding.accountId,providerId:dsh,alias:'DSH',billingType:'subscription',status:'connected',
    models:[{id:modelId,name:modelId,efforts:['default']}],quotaPoolId:'dsh',unavailableModels:[]});
  const db=studio.store.db;
  db.prepare('INSERT INTO account_connections(id, details) VALUES (?,?)').run(binding.accountId,saved);
  const project=studio.createProject({name:'test',goal:'只读',workMode:'chat',general:{name:'DSH',modelId:studio.accountModel(binding).id}});
  const member=studio.members(project.id)[0];
  return {binding,saved,db,modelId,project,member};
}

test('桌面和本机派发接口均须在创建 DSH 任务前处理禁付费标志，订阅实测同样不可扣费', async t => {
  const root=mkdtempSync(join(tmpdir(),'mesh-dsh-http-'));

  const socket=createServer();
  await new Promise<void>(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const address=socket.address();
  await new Promise<void>(resolve=>socket.close(()=>resolve()));
  assert.ok(address && typeof address!=='string');
  const port=address.port;
  const env=process.env;
  process.env={...env,AI_STUDIO_HOME:root,AI_STUDIO_PORT:String(port),AI_STUDIO_MOBILE_PORT:'0',AI_STUDIO_RELEASE:'', MESH_REMOTE_RELAY_URL:'', MESH_REMOTE_RELAY_TOKEN:''};
  let calls=0;
  try {
    const {startDesktop}=await import('../src/desktop.ts');
    const {server,studio}=await startDesktop({autoDetect:false,disableAutomations:true,databaseName:'acceptance.sqlite',
      agentCheckDeps:{sandbox:async()=>null},adapters:{[dsh]:{async check(){},async complete(){calls++;throw Error('unexpected request');}}}});
    t.after(async()=>{
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      studio.close();
      rmSync(root,{recursive:true,force:true,maxRetries:3});
    });
    const {project,member,binding,db}=fixture(studio);
    studio.accounts.bind(member.id,binding);
    const base='http://127.0.0.1:'+port;
    async function blocked(path:string,input:object){
      const res=await fetch(base+'/api/'+path,{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(input)});
      const data=await res.json();
      assert.equal(res.status,403);
      assert.equal(data.code,'PAYG_CONFIRM_REQUIRED');
      assert.equal(data.stage,'billing');
      assert.equal(data.provider,dsh);
    }
    for (const flags of [{allowPayg:false},{disallowPayg:true},{allowPayg:true,disallowPayg:true},{}]){
      const task={prompt:'JS fixture',permissionLevel:'read_only',toolMode:'platform',executionMode:'fast_direct',...flags};
      await blocked('projects/'+project.id+'/runs',task);
      await blocked('mobile/projects/'+project.id+'/dispatch',task);
    }
    for (const endpoint of ['projects/','mobile/projects/']) {
      const res=await fetch(base+'/api/'+endpoint+project.id+'/draft-brief',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({prompt:'只读'})});
      assert.equal(res.status,403);
      assert.equal((await res.json()).code,'PAYG_CONFIRM_REQUIRED');
    }
    await blocked('agent-checks/run',{provider:dsh,force:true,spendQuota:true});
    assert.equal(db.prepare('SELECT count(*) n FROM studio_runs').get()?.n,0);
    assert.equal(calls,0);
    const post=async (path:string, body:object)=>fetch(base+'/api/'+path,{method:'POST',
      headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(body)});
    const live={provider:dsh,force:true,spendQuota:true,allowMeteredProbe:true};
    for (const denial of [{disallowPayg:true},{allowPayg:false},{allowMeteredProbe:'true'},{allowPayg:true,allowMeteredProbe:false}]) {
      await blocked('agent-checks/run',{...live,...denial});
    }
    // No sandbox in this fixture. Billing consent reaches the isolation gate without granting execution.
    const authorized=await post('agent-checks/run',live);
    assert.equal(authorized.status,200);
    const report=await authorized.json();
    assert.equal(report.level,'refused');
    assert.equal(report.harness.canReadOnly,false);
    assert.equal(report.harness.canWriteBack,false);
    await blocked('agent-checks/run',{provider:dsh,force:true,spendQuota:true});
    const task=await post('projects/'+project.id+'/runs',{prompt:'JS fixture',permissionLevel:'read_only',
      toolMode:'platform',executionMode:'fast_direct',allowPayg:true});
    assert.equal(task.status,202);
    const {id}=await task.json();
    let state='';
    for(let i=0;i<100;i++){
      state=String(db.prepare('SELECT state FROM studio_runs WHERE id=?').get(id)?.state);
      if (state==='PAUSED') break;
      await new Promise(resolve=>setTimeout(resolve,60));
    }
    assert.equal(state,'PAUSED');
    assert.equal(calls,0);
    await blocked('projects/'+project.id+'/runs',{prompt:'JS fixture',allowPayg:false});
    assert.equal(db.prepare('SELECT count(*) n FROM studio_runs').get()?.n,1);
    let textCalls=0, simulated='text-only-ok';
    studio.textDrivers.set(dsh,{
      accepts:id=>id===binding.modelId, catalog:async()=>[binding.modelId],
      async reply(model,prompt,limit){
        textCalls++;
        assert.equal(model,binding.modelId);
        assert.ok(limit>0 && !prompt.includes('STUDIO_READ'));
        if(simulated==='timeout') throw new StudioError('MODEL_TIMEOUT','fixture timeout');
        return {answer:simulated,input:simulated==='overbudget'?9000000:15,output:8};
      },
    });
    const url='projects/'+project.id+'/runs';
    const message={prompt:'Say hello',permissionLevel:'read_only',toolMode:'platform',executionMode:'fast_direct',allowPayg:true,textOnly:true,textAccountId:binding.accountId,textModelId:binding.modelId};
    for (const flag of [{allowPayg:undefined},{allowPayg:false},{disallowPayg:true},{allowHostWide:true},{permissionLevel:'workspace'},
      {permissionLevel:'research'},{allowNativeSubagents:true},{toolMode:'native_full'},{executionMode:'team'},
      {checkMode:'self'},{autoWorktree:true},{requirePlanApproval:true},
      {textAccountId:'another-account'},{textModelId:'deepseek-account/other'},{textOnly:'true'},
      {permissionLevel:undefined,prompt:'记住：这条测试消息不应写入记忆'}]) {
      const denied=await post(url,{...message,...flag});
      assert.ok(denied.status>=400,JSON.stringify(flag));
    }
    assert.equal(textCalls,0);
    const js='function half(n){return n >>> 1;}';
    for(const answer of ['text-only-ok',js,'<<<STUDIO_CMD command="invalid">>>','{"tool_calls":[]}', '', 'timeout','overbudget']) {
      simulated=answer;
      const count=textCalls;
      const accepted=await post(url,answer==='overbudget'?{...message,customTokenBudget:100000}:message);
      const payload=await accepted.json();
      assert.equal(accepted.status,202,JSON.stringify(payload));
      const read=()=>db.prepare('SELECT state,artifact FROM studio_runs WHERE id=?').get(payload.id);
      for(let wait=0;wait<100 && read()?.state==='RUNNING';wait++) await new Promise(r=>setTimeout(r,25));
      const events=db.prepare("SELECT text FROM studio_events WHERE run_id=? AND kind='ERROR'").all(payload.id);
      const valid = answer==='text-only-ok'||answer===js;
      assert.equal(read()?.state,valid?'COMPLETED':'FAILED',JSON.stringify(events));
      if(valid) assert.equal(read()?.artifact,answer);
      const receipt=studio.calls(project.id)[0] as any;
      assert.equal(receipt.status,valid||answer==='overbudget'?'SUCCEEDED':'FAILED');
      if(answer!=='timeout') assert.equal(receipt.input_tokens,answer==='overbudget'?9000000:15);
      const replay=await post(url+'/'+payload.id+'/replay',{allowPayg:true});
      assert.ok(replay.status>=400);
      assert.equal(textCalls,count+1);
      assert.equal(calls,0);
    }
  } finally { process.env=env; }
});

test('DSH text worker has no tool schema, requires exact account model and accepts only a complete stop', async()=>{
  const {textRequest}=await import('../src/dsh-text-worker.mjs');
  const model='deepseek-account/deepseek-flash';
  const message={model,op:'message',metered:true,text:'test',limit:50};
  let requests=0;
  const stream:any[]=[{type:'text-delta',text:'OK'},{type:'usage',usage:{inputTokens:20,outputTokens:1}},{type:'finish',reason:{kind:'stop'}}];
  const llm={listModels:async()=>[{provider:'deepseek-account',id:'deepseek-flash'}],
    async *stream(options:any){
      requests++;
      assert.deepEqual(options.tools,[]);
      assert.equal(options.model,'deepseek-flash');
      assert.equal(options.provider,'deepseek-account');
      assert.equal(options.maxTokens,50);
      yield* stream;
    }};
  assert.deepEqual((await textRequest(llm,{op:'catalog'})).models,[model]);
  for(const extra of [{metered:false},{model:'deepseek-official/deepseek-flash'},{model:'deepseek-account/other'},{limit:0}]){
    assert.equal((await textRequest(llm,{...message,...extra})).error,'selection');
  }
  assert.equal(requests,0);
  assert.deepEqual(await textRequest(llm,message),{model,answer:'OK',input:20,output:1,cached:null});
  stream.pop();
  assert.equal((await textRequest(llm,message)).error,'response');
  for(const end of [{type:'tool-call-delta'},{type:'finish',reason:{kind:'max-tokens'}},{type:'finish',reason:{kind:'tool-calls'}}]){
    stream.push(end);
    const bad=await textRequest(llm,message);
    assert.equal(bad.error,'response'); assert.equal(bad.input,20); assert.equal(bad.output,1); assert.equal(bad.answer,undefined); stream.pop();
  }
});

test('DSH 纯文本进度仅上报活动和累计计数，合并高频片段并在结束前补齐',async t=>{
  const {textRequest}=await import('../src/dsh-text-worker.mjs');
  const model='deepseek-account/deepseek-flash';
  const message={op:'message',model,metered:true,limit:100,text:'private prompt'};
  const events:unknown[]=[];
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const llm={listModels:async()=>[{provider:'deepseek-account',id:'deepseek-flash'}],
    async *stream(){
      yield {type:'block-start',blockType:'reasoning'};
      for(let i=0;i<100;i++) yield {type:'reasoning-delta',text:'private reasoning'};
      yield {type:'block-end',block:{type:'reasoning',text:'reasoning snapshot'}};
      yield {type:'block-start',blockType:'text'};
      yield {type:'text-delta',text:'  '};
      assert.deepEqual(events,[{kind:'reasoning'}]);
      yield {type:'text-delta',text:'好😀'};
      assert.deepEqual(events.at(-1),{kind:'answer',chars:2});
      for(const text of ['好😀','好😀呀',' A']) yield {type:'text-delta',text};
      yield {type:'block-end',block:{type:'text',text:'好😀呀 A'}};
      for(const outputTokens of [3,3,2,3.5,-1,'99',4]) yield {type:'usage',usage:{outputTokens}};
      assert.deepEqual(events,[{kind:'reasoning'},{kind:'answer',chars:2},{kind:'tokens',tokens:3}]);
      now+=1000;
      yield {type:'text-delta',text:'!'};
      yield {type:'text-delta',text:'。'};
      yield {type:'usage',usage:{inputTokens:20,outputTokens:7,cacheReadTokens:5}};
      yield {type:'finish',reason:{kind:'stop'}};
    }};
  const report=(event:unknown)=>{events.push(event);};
  assert.deepEqual(await textRequest(llm,{op:'catalog'},report),{models:[model]});
  assert.deepEqual(await textRequest(llm,{...message,metered:false},report),{error:'selection'});
  assert.deepEqual(events,[]);
  assert.deepEqual(await textRequest(llm,message,report),
    {model,answer:'  好😀好😀好😀呀 A!。',input:20,output:7,cached:5});
  assert.deepEqual(events,[{kind:'reasoning'},{kind:'answer',chars:2},{kind:'tokens',tokens:3},
    {kind:'answer',chars:6},{kind:'tokens',tokens:4},{kind:'answer',chars:7},{kind:'tokens',tokens:7}]);
});

test('DSH 进度回调失败、推理或流中断不改变答复与计费',async()=>{
  const {textRequest}=await import('../src/dsh-text-worker.mjs');
  const model='deepseek-account/deepseek-flash';
  const message={op:'message',model,metered:true,limit:100,text:'test'};
  const events:unknown[]=[];
  let complete=false;
  const llm={listModels:async()=>[{provider:'deepseek-account',id:'deepseek-flash'}],
    async *stream(){
      yield {type:'block-start',block:{type:'reasoning'}};
      if(!complete) yield {type:'text-delta',text:'hidden in reasoning block'};
      else yield {type:'reasoning-delta',text:'hidden'};
      yield {type:'block-end',blockType:'reasoning'};
      yield {type:'usage',usage:{inputTokens:23,outputTokens:6}};
      if(!complete) throw Error('private diagnostic');
      yield {type:'text-delta',text:'OK'};
      yield {type:'finish',reason:{kind:'stop'}};
    }};
  const bad=await textRequest(llm,message,(event:unknown)=>{events.push(event);throw Error('observer');});
  assert.deepEqual(events,[{kind:'activity'},{kind:'tokens',tokens:6}]);
  assert.deepEqual(bad,{model,error:'response',input:23,output:6,cached:null});
  assert.deepEqual(bad,await textRequest(llm,message));
  complete=true;
  assert.deepEqual(await textRequest(llm,message,async()=>{throw Error('observer');}),await textRequest(llm,message));
});

test('DSH 文本驱动仅在订阅进度时开启 IPC，过滤异常消息并保持取消和超时',async t=>{
  const {dshText}=await import('../src/text-channel.ts');
  const {syncBuiltinESMExports}=await import('node:module');
  const {default:fs}=await import('node:fs');
  const {default:childProcess}=await import('node:child_process');
  const {EventEmitter}=await import('node:events');
  const {PassThrough}=await import('node:stream');
  const model='deepseek-account/deepseek-flash';
  const events:unknown[]=[];
  const channels:string[][]=[];
  let hold=false;
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(fs,'existsSync',()=>true);
  t.mock.method(fs,'statSync',()=>({isFile:()=>true}));
  t.mock.method(fs,'mkdtempSync',()=>'mock-scratch');
  t.mock.method(fs,'rmSync',()=>{});
  t.mock.method(childProcess,'spawn',(_exe:string,_args:string[],opts:{stdio:string[]})=>{
    channels.push(opts.stdio);
    const stdin=new PassThrough(), stdout=new PassThrough();
    const child=Object.assign(new EventEmitter(),{stdin,stdout,kill(){
      child.emit('message',{kind:'answer',chars:99});
      child.emit('close',null);
    }});
    stdin.on('data',data=>{
      const input=JSON.parse(data.toString());
      if(hold) return;
      for(const event of [null,'raw log',{kind:'log',text:'log'},{kind:'activity',text:'reasoning'},
        {kind:'answer',chars:2,text:'OK'},{kind:'answer',chars:1},{kind:'answer',chars:128001},
        {kind:'tokens',tokens:'4'},{kind:'tokens',tokens:3.5},{kind:'tokens',tokens:4,extra:'private'},{kind:'tokens',tokens:4}])
        child.emit('message',event);
      stdout.write(JSON.stringify(input.op==='catalog'?{models:[model]}:{model,answer:'OK',input:6,output:4,cached:2})+'\n');
      child.emit('close',0);
    });
    return child;
  });
  syncBuiltinESMExports();
  const report=(event:unknown)=>{events.push(event);throw Error('observer');};
  assert.deepEqual(await dshText.catalog(),[model]);
  const plain=await dshText.reply(model,'test',10);
  assert.deepEqual(plain,{answer:'OK',input:6,output:4,cached:2,toolMode:'platform'});
  assert.deepEqual(await dshText.reply(model,'test',10,undefined,report),plain);
  assert.deepEqual(channels.map(stdio=>stdio.includes('ipc')),[false,false,true]);
  assert.deepEqual(events,[{kind:'activity'},{kind:'answer',chars:2},{kind:'tokens',tokens:4}]);
  hold=true;
  const controller=new AbortController();
  const pending=dshText.reply(model,'test',10,controller.signal,report);
  controller.abort();
  await assert.rejects(pending,{code:'RUN_STOPPED'});
  const timeout=dshText.reply(model,'test',10,undefined,report);
  t.mock.timers.tick(300000);
  await assert.rejects(timeout,{code:'TEXT_TIMEOUT'});
  assert.equal(events.length,3);
});

test('DSH cannot turn a mislabeled reasoning fragment into a successful visible response',async()=>{
  const {textRequest}=await import('../src/dsh-text-worker.mjs');
  const model='deepseek-account/deepseek-flash';
  const llm={listModels:async()=>[{provider:'deepseek-account',id:'deepseek-flash'}],
    async *stream(){
      yield {type:'block-start',block:{type:'reasoning'}};
      yield {type:'text-delta',text:'hidden'};
      yield {type:'block-end',blockType:'reasoning'};
      yield {type:'text-delta',text:'visible'};
      yield {type:'usage',usage:{inputTokens:10,outputTokens:3}};
      yield {type:'finish',reason:{kind:'stop'}};
    }};
  for(const cb of [undefined,()=>{}]){
    const reply=await textRequest(llm,{op:'message',model,metered:true,limit:100,text:'test'},cb);
    assert.equal(reply.answer,'visible');
    assert.equal(reply.output,3);
  }
});
