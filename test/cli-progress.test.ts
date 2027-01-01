import assert from 'node:assert/strict';
import cp, { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { completeExternal } from '../src/external.ts';
import type { ModelExecution, ModelProgressEvent } from '../src/types.ts';

const json = (...events: unknown[]) => events.map(e => JSON.stringify(e)).join('\r\n');
const help = '--print --output-format stream-json --include-partial-messages --verbose';
const secret = 'private-fixture-C:/redacted/input';
const result = { type:'result', subtype:'success', is_error:false, result:'中🌏!', session_id:'abcdef12',
  usage:{input_tokens:4, cache_creation_input_tokens:5, cache_read_input_tokens:6, output_tokens:7} };
const partial = (text: string, uuid: string) => ({type:'stream_event', uuid,
  event:{type:'content_block_delta', index:1, delta:{type:'text_delta', text}}});
const assistant = {type:'assistant', message:{role:'assistant',content:[
  {type:'thinking',thinking:secret}, {type:'tool_use',input:{text:secret}}, {type:'text',text:'中🌏!'},
]}};

// Exercise completeExternal with process and filesystem calls intercepted in memory.
// Assert bindings before execution so a mock setup failure cannot launch a real CLI.
function offline(t: TestContext, provider:'codex'|'antigravity'|'claude-code') {
  const events: ModelProgressEvent[] = [];
  const requests: string[][] = [];
  let probes = 0;
  let kills = 0;
  const mock = {
    stdout:'', stderr:'', code:0, help, beforeClose:()=>{},
    intro:'', cleanups:[] as string[], deferCleanup:null as null|((finish:()=>void)=>void),
    get probes() { return probes; }, get kills() { return kills; }, events, requests,
    run(execution: ModelExecution = {}) {
      return completeExternal({id:'offline',name:'offline',provider,model:'default',timeoutMs:300000,
        port:0,maxOutput:1024,temperature:0}, 'system', secret, 'high',
        {toolMode:'platform', onProgress:event=>events.push(event), ...execution});
    },
  };
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const fakeSpawn = t.mock.method(cp, 'spawn', (_exe:string, args:string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
      kill() { kills++; return true; },
    });
    const capability = args[0] === '--help';
    const status = args[0] === 'login' && args[1] === 'status';
    const cleanup = args[0] === 'conversations' && args[1] === 'clean';
    const prompt = !capability && !status && !cleanup;
    if (capability) probes++;
    if (prompt) requests.push(args);
    child.stdin.on('finish', async () => {
      if (prompt && mock.intro) {
        child.stdout.write(mock.intro+'\n');
        await new Promise<void>(resolve=>setImmediate(resolve));
      }
      const bytes = Buffer.from(capability ? mock.help : status ? 'Logged in using ChatGPT' : cleanup ? '' : mock.stdout);
      if (prompt) child.stderr.write(mock.stderr);
      const split = bytes.indexOf(Buffer.from('🌏'));
      if (split >= 0) child.stdout.write(bytes.subarray(0, split + 1));
      child.stdout.end(bytes.subarray(split >= 0 ? split + 1 : 0));
      child.stderr.end();
      if (cleanup) {
        mock.cleanups.push(args.at(-1)!);
        if (mock.deferCleanup) return mock.deferCleanup(()=>child.emit('close',0));
      }
      if (prompt) mock.beforeClose();
      child.emit('close', prompt ? mock.code : 0);
    });
    return child;
  });
  t.mock.method(fs, 'stat', async () => ({isFile:()=>true}));
  t.mock.method(fs, 'readdir', async () => []);
  const noop = async () => {};
  const fakes = [t.mock.method(fs,'mkdir',noop),t.mock.method(fs,'mkdtemp',async ()=>'virtual'),
    t.mock.method(fs,'rm',noop),t.mock.method(fs,'writeFile',noop)];
  syncBuiltinESMExports();
  assert.equal(spawn, fakeSpawn);
  [mkdir,mkdtemp,rm,writeFile].forEach((fn,i)=>assert.equal(fn,fakes[i]));
  return mock;
}

test('Claude reports live Unicode counts only, reconciles snapshots and preserves the final usage receipt', async t => {
  const m = offline(t,'claude-code');
  m.stderr = json(partial(secret,'stderr'));
  m.stdout = json(
    {type:'system',subtype:'init',session_id:'abcdef12',cwd:secret},
    {type:'user',message:{role:'user',content:secret}}, {type:'heartbeat',text:secret},
    {type:'stream_event',event:{type:'message_start',message:{usage:{input_tokens:999,output_tokens:1}}}},
    {type:'stream_event',event:{type:'content_block_delta',delta:{type:'thinking_delta',thinking:secret}}},
    {type:'stream_event',event:{type:'content_block_delta',delta:{type:'input_json_delta',partial_json:secret}}},
    {...partial(secret,'replay'),isReplay:true}, {...partial(secret,'nested'),parent_tool_use_id:'child'},
    partial('中🌏','delta-1'),partial('中🌏','delta-1'),partial('!','delta-2'),assistant,
    {type:'stream_event',event:{type:'message_delta',usage:{input_tokens:998,output_tokens:7}}},
    {type:'stream_event',event:{type:'message_delta',usage:{output_tokens:2}}}, result);
  const expected = [{kind:'reasoning'},{kind:'answer',chars:2},{kind:'answer',chars:3},{kind:'tokens',tokens:7}];
  m.beforeClose = () => assert.deepEqual(m.events,expected);
  const actual = await m.run();
  assert.deepEqual(m.events, expected);
  assert.deepEqual(actual,{answer:'中🌏!',input:15,output:7,cached:6,sessionId:null,sessionResumed:false,toolMode:'platform'});
  assert.equal(m.requests.length,1);
  const [args] = m.requests;
  for (const flag of ['-p','--include-partial-messages','--verbose','--no-session-persistence','--strict-mcp-config','--disable-slash-commands']) assert.ok(args.includes(flag));
  for (const [flag,value] of [['--output-format','stream-json'],['--tools',''],['--permission-mode','dontAsk'],['--max-turns','1'],['--effort','high']]) {
    assert.equal(args[args.indexOf(flag)+1],value);
  }
});

test('Claude emits only a reasoning marker for distinct nonblank thinking deltas, never for tool or snapshot contents', async t => {
  const m=offline(t,'claude-code');
  const think=(thinking:unknown,uuid:string,index=0)=>({type:'stream_event',uuid,
    event:{type:'content_block_delta',index,delta:{type:'thinking_delta',thinking}}});
  m.stderr=json(think(secret,'stderr'));
  m.stdout=json(
    {type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'thinking',thinking:secret}}},
    think('   \n','blank'),think(null,'null'),think(123,'invalid'),
    think(secret,'first'),think(secret,'first'),think(secret,'second'),
    {type:'stream_event',event:{type:'content_block_start',index:1,content_block:{type:'tool_use'}}},
    think(secret,'tool',1), {type:'assistant',message:{role:'assistant',content:[{type:'thinking',thinking:secret}]}});
  await assert.rejects(m.run(),{code:'MODEL_RESPONSE'});
  assert.deepEqual(m.events,[{kind:'activity'},{kind:'reasoning'},{kind:'reasoning'}]);
});

test('AGY emits only a reasoning marker for distinct nonblank thinking deltas', async t => {
  const m=offline(t,'antigravity');
  const think=(thinking_delta:unknown,uuid:string,extra={})=>({event:'step_update',uuid,step_update:{thinking_delta,...extra}});
  m.stderr=json(think(secret,'stderr'));
  m.stdout=json(think('', 'empty'),think(' \n','blank'),think({},'bad'),think(secret,'first'),
    think(secret,'first'),think(secret,'second'),think(secret,'tool',{type:'tool_call'}),
    think(secret,'user',{role:'user'}),{event:'init',step_update:{thinking_delta:secret}});
  await assert.rejects(m.run(),{code:'MODEL_RESPONSE'});
  assert.deepEqual(m.events,[{kind:'reasoning'},{kind:'reasoning'}]);
});

test('Claude rejects interrupted, fake, empty, conflicting or erroneous finals without a replay or leaking diagnostics', async t => {
  const m = offline(t,'claude-code');
  for (const [stdout,code,exit] of [
    [json(partial('中','id'),assistant),'MODEL_RESPONSE',0],
    [json({type:'user',result:secret}, {...result,parent_tool_use_id:'child'}),'MODEL_RESPONSE',0],
    [json(assistant,{...result,result:'  '}),'MODEL_RESPONSE',0],
    [json(result,result),'MODEL_RESPONSE',0],
    [json({type:'system',subtype:'init',session_id:'other'},result),'MODEL_SESSION_RESUME',0],
    [json({...result,is_error:true,result:'requires usage credits '+secret}),'MODEL_CREDITS_REQUIRED',0],
    [json({...result,subtype:'error_during_execution',errors:['401 Unauthorized '+secret]}),'MODEL_AUTH',1],
    [json(assistant,{...result,is_error:true,result:'usage limit '+secret}),'MODEL_QUOTA',1],
    [json({type:'user',message:'quota '+secret},assistant),'MODEL_CLI',1],
  ] as const) {
    m.stdout = stdout;
    m.stderr = 'unknown option '+secret;
    m.code = exit;
    const before = m.requests.length;
    await assert.rejects(m.run(), (e: any) => {
      assert.equal(e.code,code);
      assert.ok(!(e.message+JSON.stringify(e.meta)).includes(secret));
      return true;
    });
    assert.equal(m.requests.length,before+1);
  }
});

test('Claude preserves required resume identity and cannot restart a truncated resume', async t => {
  const m = offline(t,'claude-code');
  const resume = {persistSession:true,requireResume:true,resumeSessionId:result.session_id};
  m.stdout = json(partial('中','part'),result);
  const out = await m.run(resume);
  assert.equal(out.sessionId,result.session_id);
  assert.equal(out.sessionResumed,true);
  assert.ok(m.requests[0].includes('--resume') && m.requests[0].includes('stream-json'));
  assert.ok(!m.requests[0].includes('--no-session-persistence'));
  m.stdout = json(assistant);
  await assert.rejects(m.run(resume),{code:'MODEL_SESSION_RESUME'});
  assert.equal(m.requests.length,2);
});

test('Claude keeps the old command without a callback, outside platform mode and with a legacy CLI', async t => {
  const m = offline(t,'claude-code');
  m.stdout = JSON.stringify(result,null,2);
  assert.equal((await m.run({onProgress:undefined})).answer,result.result);
  assert.equal((await m.run({toolMode:'hybrid_native_search'})).answer,result.result);
  assert.equal(m.probes,0);
  assert.deepEqual(m.events,[]);
  m.help = '--print --output-format json';
  assert.equal((await m.run()).answer,result.result);
  assert.equal(m.probes,1);
  assert.deepEqual(m.events,[{kind:'answer',chars:3},{kind:'tokens',tokens:7}]);
  assert.equal(m.requests.length,3);
  assert.ok(m.requests.every(args=>args.includes('json') && !args.includes('--verbose')));
});

test('Codex counts agent snapshots once, preserves turn completion and validates file replies', async t => {
  const m = offline(t,'codex');
  const message = (text:string,phase = 'final_answer',type = 'item.completed') => ({type,item:{type:'agent_message',phase,text}});
  const done = {type:'turn.completed',usage:{input_tokens:100,output_tokens:4,cached_input_tokens:6}};
  m.stderr = json(message(secret), done);
  m.stdout = json({type:'thread.started',thread_id:'abcdef12'},{type:'turn.started'},
    {type:'item.completed',item:{type:'user_message',text:secret}},
    {type:'item.completed',item:{type:'command_execution',command:secret}},
    {type:'item.completed',item:{type:'reasoning',text:secret}},
    message(secret,'commentary'),message('中🌏','final_answer','item.updated'),message('中🌏!'),message('中🌏!'),done);
  const response = await m.run();
  assert.equal(response.answer,result.result);
  assert.ok(m.requests[0].includes('read-only') && m.requests[0].includes('--ignore-user-config'));
  assert.deepEqual(m.events,[{kind:'activity'},{kind:'activity'},{kind:'answer',chars:2},{kind:'answer',chars:3},{kind:'tokens',tokens:4}]);
  m.events.length=0;
  m.stdout = json(message(json({mesh_response:result.result})),done);
  assert.equal((await m.run({platformFileReply:true})).answer,result.result);
  assert.deepEqual(m.events,[{kind:'answer',chars:3},{kind:'tokens',tokens:4}]);
  m.stdout = json(message('unfinished'));
  await assert.rejects(m.run(),{code:'MODEL_RESPONSE'});
  m.stdout = json({type:'turn.failed',error:{message:'429 '+secret}});
  await assert.rejects(m.run(),(e:any)=>e.code==='MODEL_BUSY' && !e.message.includes(secret));
  assert.equal(m.requests.length,4);
});

test('AGY counts only step text, ignores noise and requires a consistent result', async t => {
  const m = offline(t,'antigravity');
  const step = (text_delta:string, extra = {}) => ({event:'step_update',step_update:{text_delta,...extra}});
  const end = {event:'result',result:{status:'SUCCESS',response:'中🌏!',usage:{output_tokens:3}}};
  m.stderr=json(step(secret));
  m.stdout = 'diagnostic\r\n'+json({event:'init',conversation_id:'abcdef12'}, {event:'user',message:{text:secret}},
    {event:'heartbeat',text:secret},step(secret,{role:'user'}),step(secret,{type:'tool_call'}),
    step('中🌏'),step('!'),end);
  assert.equal((await m.run()).answer,result.result);
  assert.deepEqual(m.events,[{kind:'answer',chars:2},{kind:'answer',chars:3},{kind:'tokens',tokens:3}]);
  assert.ok(m.requests[0].includes('--sandbox') && m.requests[0].includes('plan'));
  m.stdout=json(step('unfinished'));
  await assert.rejects(m.run(),{code:'MODEL_RESPONSE'});
  m.stdout=json({event:'init',conversation_id:'abcdef12'},{event:'result',result:{...end.result,conversation_id:'other'}});
  await assert.rejects(m.run(),{code:'MODEL_SESSION_RESUME'});
  m.stdout=json({event:'result',result:{status:'ERROR',error:'401 '+secret}});
  await assert.rejects(m.run(),(e:any)=>e.code==='MODEL_AUTH' && !e.message.includes(secret));
  assert.equal(m.requests.length,4);
});

test('Callback failures, cancellation and oversized verbose output do not cause a second prompt', async t => {
  const m = offline(t,'claude-code');
  m.stdout = json(partial('中','one'),result);
  assert.equal((await m.run({onProgress:()=>{throw Error('observer');}})).answer,result.result);
  const controller = new AbortController();
  await assert.rejects(m.run({signal:controller.signal,onProgress:()=>controller.abort()}),{code:'RUN_STOPPED'});
  m.stdout = 'x'.repeat(2_000_001)+'\n'+json(result);
  await assert.rejects(m.run(),{code:'MODEL_OUTPUT_LIMIT'});
  assert.equal(m.requests.length,3);
  assert.equal(m.kills,2);
});

test('Claude progress respects the idle timeout, timed reply deadline and hard cap', async t => {
  const m=offline(t,'claude-code');
  t.mock.timers.enable({apis:['setTimeout']});
  m.stdout=json(partial('中','start'),result);
  m.beforeClose=()=>t.mock.timers.tick(300001);
  await assert.rejects(m.run(),{code:'MODEL_TIMEOUT'});
  const timed = () => m.run({signal:new AbortController().signal,cliDeadlineMs:Date.now()+600000});
  assert.equal((await timed()).answer,result.result);
  m.beforeClose=()=>t.mock.timers.tick(1500001);
  await assert.rejects(timed(),{code:'MODEL_TIMEOUT'});
  assert.equal(m.requests.length,3);
  assert.equal(m.kills,2);
});

test('Claude multiple errors retain the usage credit refusal even before generic throttling',async t=>{
  const m=offline(t,'claude-code');
  m.stdout=json({type:'error',message:'Fable requires usage credits'}, {...result,is_error:true,result:'429 rate limited'});
  await assert.rejects(m.run(),{code:'MODEL_CREDITS_REQUIRED'});
  m.stdout=json({...result,is_error:true,result:'429 rate limited'});
  m.stderr='Fable requires usage credits';
  m.code=1;
  await assert.rejects(m.run(),{code:'MODEL_CREDITS_REQUIRED'});
});
test('Claude bounded verbose framing can exceed the plain answer cap without resubmission',async t=>{
  const m=offline(t,'claude-code');
  m.stdout=(json({type:'system',subtype:'status',padding:'x'.repeat(1000)})+'\n').repeat(2100)+json(result);
  assert.equal((await m.run()).answer,result.result);
  assert.equal(m.requests.length,1);
});

test('AGY real CLI step_type only accepts matching agent_response frames and increasing output counters',async t=>{
  const m=offline(t,'antigravity');
  const id='893d0f91-daf4-4d6d-8f3b-deab3a72c9ff';
  const step=(step_type:string,data:object)=>({event:'step_update',step_update:{conversation_id:id,step_type,...data}});
  const end={event:'result',result:{status:'SUCCESS',conversation_id:id,response:'ok',usage:{output_tokens:19}}};
  m.stdout=json({event:'init',conversation_id:id},step('user_input',{text_delta:secret}),
    step('tool_result',{text_delta:secret}),step('agent_response',{text_delta:'ok',usage:{output_tokens:13}}),
    step('agent_response',{usage:{output_tokens:13}}),end);
  const reply=await m.run();
  assert.equal(reply.answer,'ok');
  assert.deepEqual(m.events,[{kind:'answer',chars:2},{kind:'tokens',tokens:13},{kind:'tokens',tokens:19}]);
  m.stdout=json({event:'init',conversation_id:id},step('agent_response',{conversation_id:'wrong',text_delta:secret}),end);
  await assert.rejects(m.run(),{code:'MODEL_SESSION_RESUME'});
  assert.equal(m.events.filter(x=>x.kind==='answer').length,1);
});

test('AGY receipt is available before cleanup and cleanup requires a fresh matching init',async t=>{
  const m=offline(t,'antigravity');
  const id='aaaa1111-bbbb-4ccc-aaaa-0123456789ab';
  const init={event:'init',conversation_id:id};
  const end={event:'result',result:{status:'SUCCESS',response:'ok',conversation_id:id}};
  let birth=Date.now()-10000, inode=2n**55n;
  t.mock.method(fs,'lstat',async(path:string,opts?:{bigint?:boolean})=>{
    if (path.endsWith('-wal')) throw Error('no WAL');
    return {isFile:()=>path.endsWith('.db'),isDirectory:()=>!path.endsWith('.db'),isSymbolicLink:()=>false,
      ...(opts?.bigint ? {nlink:1n,birthtimeMs:BigInt(birth),birthtimeNs:BigInt(birth)*1000000n,mtimeNs:BigInt(birth)*1000000n,size:5n,ino:inode,dev:1n}
        : {nlink:1,birthtimeMs:birth,mtimeMs:birth,size:5,ino:Number(inode),dev:1})};
  });
  syncBuiltinESMExports();
  m.stdout=json(end);
  assert.equal((await m.run()).answer,'ok');
  m.stdout=json(init,end);
  assert.equal((await m.run()).answer,'ok');
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.deepEqual(m.cleanups,[]);
  m.stdout=json(end,end);
  await assert.rejects(m.run(),{code:'MODEL_SESSION_RESUME'});
  let release:(()=>void)|undefined;
  birth=Date.now();
  t.mock.method(Date,'now',()=>birth);
  m.intro=json(init);
  m.stdout=json(end);
  m.beforeClose=()=>{inode++;};
  assert.equal((await m.run()).answer,'ok');
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.deepEqual(m.cleanups,[],'replacement must revoke cleanup');
  m.beforeClose=()=>{};
  m.deferCleanup=done=>{release=done;};
  let answer='';
  const receipt=m.run().then(r=>{answer=r.answer;});
  try {
    for(let i=0;i<50&&!release;i++)await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(m.cleanups,[id]);
    assert.equal(answer,'ok');
  } finally { release?.(); await receipt; }
});
