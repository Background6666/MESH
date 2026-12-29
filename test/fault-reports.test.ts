import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,symlinkSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {FaultReports} from '../src/fault-reports.ts';
import {StudioError} from '../src/types.ts';
import {Studio} from '../src/studio.ts';
import {Workflow} from '../src/workflow.ts';

const marker='PRIVATE_DO_NOT_RECORD';
function fixture(t:TestContext){
  const home=mkdtempSync(join(tmpdir(),'mesh-fault-test-'));
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5}));
  return {home,reports:new FaultReports(home)};
}
const wait=()=>new Promise<void>(ok=>setImmediate(ok));
async function until(test:()=>boolean){
  const start=Date.now();
  while(!test()&&Date.now()-start<12000)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(test());
}

test('an uncaught exception in a real disposable desktop process produces a TXT before exit; restart and acknowledgement persist',async t=>{
  const {home,reports}=fixture(t);
  const socket=createServer();
  await new Promise<void>(ok=>socket.listen(0,'127.0.0.1',ok));
  const port=(socket.address() as {port:number}).port;
  await new Promise<void>(ok=>socket.close(()=>ok()));
  const env={...process.env,AI_STUDIO_HOME:home,AI_STUDIO_PORT:String(port),AI_STUDIO_MOBILE_PORT:'0',
    MESH_REMOTE_RELAY_TOKEN:'',MESH_REMOTE_RELAY_URL:'',MESH_AUTODETECT:'0',MESH_DISABLE_AUTOMATIONS:'1'};
  const setup=`
    import {startDesktop} from './src/desktop.ts';
    const {studio,server}=await startDesktop({autoDetect:false,disableAutomations:true,databaseName:'acceptance.sqlite'});
  `;
  const runChild=(body:string)=>spawnSync(process.execPath,['--input-type=module','-e',setup+body],{env,windowsHide:true,
    cwd:new URL('..',import.meta.url),timeout:30000,encoding:'utf8'});
  const first=runChild(`
    import {FaultReports} from './src/fault-reports.ts';
    setImmediate(()=>{new FaultReports(process.env.AI_STUDIO_HOME).read('PRIVATE_DO_NOT_RECORD');});
  `);
  assert.equal(first.status,1,first.stderr);
  assert.equal(reports.list().reports.length,1);
  const [row]=reports.list().reports;
  assert.equal(row.kind,'crash');assert.equal(row.code,'UNCAUGHT_EXCEPTION');assert.ok(row.unread);
  const {text}=reports.read(row.id);
  assert.match(text,/src\/fault-reports\.ts:\d+:\d+/);assert.match(text,/Node\.js/);
  assert.ok(!text.includes(home)&&!text.includes(marker)&&!text.includes('file:///'));
  const next=runChild(`
    import assert from 'node:assert/strict';
    const origin='http://127.0.0.1:'+process.env.AI_STUDIO_PORT;
    const api=async(path='',payload)=>fetch(origin+'/api/fault-reports'+path,payload?{method:'POST',
      headers:{origin,'content-type':'application/json'},body:JSON.stringify(payload)}:{});
    try{
      const response=await api();assert.equal(response.headers.get('cache-control'),'no-store');
      const {reports:[row]}=await response.json();assert.equal(row.unread,true);
      assert.equal((await api('/read',{id:'../outside'})).status,400);
      const {text}=await (await api('/read',{id:row.id})).json();assert.match(text,/UNCAUGHT_EXCEPTION/);
      assert.ok((await api('/ack',{id:row.id})).ok);
      assert.equal((await (await api()).json()).reports[0].unread,false);
      const bad=await fetch(origin+'/api/fault-reports/open',{method:'POST',headers:{origin:'https://unrelated.invalid','content-type':'application/json'},body:'{}'});
      assert.ok(!bad.ok);
    } finally {server.closeAllConnections();await new Promise(r=>server.close(r));studio.close();}
  `);
  assert.equal(next.status,0,next.stderr);assert.equal(new FaultReports(home).list().reports[0].unread,false);
  assert.equal(reports.list().reports.length,1);
});

test('browser sanitization, text integrity, redaction and duplicate suppression',t=>{
  const {reports}=fixture(t);
  reports.browser({type:'TypeError',file:'studio.js',line:123,column:4,message:marker});
  reports.browser({type:'TypeError',file:'ui-adapter.js',line:123,column:4,message:marker});
  const rows=reports.list().reports;
  assert.equal(rows.length,1);assert.equal(rows[0].unread,false);
  const {filename,text}=reports.read(rows[0].id);
  assert.match(text,/at web\/studio.js:123:4/);assert.ok(!text.includes(marker));
  writeFileSync(join(reports.folder,filename),marker);
  assert.throws(()=>reports.read(rows[0].id),{code:'INVALID_INPUT'});
  const error=new TypeError(marker);
  error.stack='TypeError: '+marker+'\n    at '+marker+' (file:///private/'+marker+'.ts:4:2)';
  const r=reports.capture('server',error)!;
  const clean=reports.read(r.id).text;
  assert.match(clean,/TypeError/);assert.ok(!clean.includes(marker));
  assert.throws(()=>reports.ack('../outside'),{code:'INVALID_INPUT'});
});

test('bounded history leaves unrelated files alone, linked report folders fail closed',async t=>{
  const {reports,home}=fixture(t);reports.list();
  const other=join(reports.folder,'keep.txt');writeFileSync(other,marker);
  for(let i=0;i<53;i++){reports.capture('server',new Error(marker));await new Promise(r=>setTimeout(r,2));}
  assert.equal(reports.list().reports.length,50);
  assert.equal(readdirSync(reports.folder).length,51);assert.equal(readFileSync(other,'utf8'),marker);
  const unsafe=new FaultReports(join(home,'links'));mkdirSync(join(home,'links'));
  symlinkSync(reports.folder,unsafe.folder,process.platform==='win32'?'junction':'dir');
  assert.equal(unsafe.capture('crash',new Error(marker)),null);assert.equal(unsafe.list().available,false);
});

test('failure of a model in a real workflow preserves the sanitized fault, never the prompt',async t=>{
  const {reports}=fixture(t);
  const studio=new Studio(':memory:',{antigravity:{async check(){},async complete(){throw new StudioError('MODEL_AUTH',marker);}}});
  const workflow=new Workflow(studio,{faultReports:reports});
  try {
    const m=studio.saveExternal('antigravity','offline',marker);
    const p=studio.createProject({name:marker,goal:marker,workMode:'chat',general:{name:'Test',modelId:m.id}});
    const id=workflow.start(p.id,marker,undefined,undefined,{executionMode:'fast_direct',permissionLevel:'read_only',disallowPayg:true});
    await until(()=>!workflow.isRunActive(id));
    const rows=reports.list().reports;
    assert.equal(rows.length,1);assert.equal(rows[0].kind,'task');
    const {text}=reports.read(rows[0].id);
    assert.match(text,/MODEL_AUTH/);assert.match(text,/antigravity/);
    assert.match(text,/src\/workflow\.ts:\d+:\d+/);
    assert.ok(!text.includes(marker)&&!text.includes(p.id)&&!text.includes(id));
  }finally{studio.close();}
});

for (const mode of ['deadline','stop','pause'])test('workflow '+mode+' produces only the appropriate report',async t=>{
  const {reports}=fixture(t);
  let started=false;
  let release!:()=>void;
  const pending=new Promise<void>(r=>{release=r;});
  const studio=new Studio(':memory:',{antigravity:{async check(){},async complete(_m,{execution}){
    execution?.onProgress?.({kind:'answer',chars:5530});started=true;await pending;throw new StudioError('RUN_STOPPED',marker);
  }}});
  const workflow=new Workflow(studio,{faultReports:reports});
  try{
    const m=studio.saveExternal('antigravity','offline','Offline');
    const p=studio.createProject({name:'Temporary',goal:marker,workMode:'chat',general:{name:'Test',modelId:m.id}});
    const now=Date.now();
    t.mock.timers.enable({apis:['Date','setTimeout'],now});
    const id=workflow.start(p.id,marker,undefined,undefined,{executionMode:'fast_direct',permissionLevel:'read_only',
      toolMode:'platform',disallowPayg:true,deadlineAt:new Date(now+600000).toISOString()});
    for(let n=0;n<500&&!started;n++)await wait();
    assert.ok(started);
    if(mode==='deadline')t.mock.timers.tick(600000);
    if(mode==='pause')workflow.pause(p.id,id);else workflow.stop(p.id,id);
    release();for(let n=0;n<500&&workflow.isRunActive(id);n++)await wait();
    const rows=reports.list().reports;assert.equal(rows.length,mode==='deadline'?1:0);
    if(mode==='deadline'){
      const text=reports.read(rows[0].id).text;
      assert.match(text,/DEADLINE_ALARM/);assert.match(text,/5530/);assert.match(text,/到期|截止/);
      assert.match(text,/600\.000 秒/);assert.ok(!text.includes(marker));
    }
  }finally{t.mock.timers.reset();release();studio.close();}
});

test('oversize lean input is reported before any run without recording the input or changing limits',t=>{
  const {reports}=fixture(t);
  const studio=new Studio(':memory:');
  const w=new Workflow(studio,{faultReports:reports});
  try{
    const p=studio.createProject({name:'Temporary',goal:marker,workMode:'chat',general:{name:'Test',modelId:'builtin-mock'}});
    const input=marker.padEnd(16001,'X');
    assert.throws(()=>w.start(p.id,input,undefined,undefined,{budgetTier:'lean'}),{code:'PROMPT_TOO_LONG'});
    const [row]=reports.list().reports;
    assert.equal(row.code,'PROMPT_TOO_LONG');
    const text=reports.read(row.id).text;
    assert.match(text,/lean/);assert.match(text,/16001.*16000/);
    assert.ok(!text.includes(marker));assert.equal(w.snapshot(p.id).runs.length,0);
  }finally{studio.close();}
});

test('opening the folder passes only the local fixed report path to the file manager',async t=>{
  const {reports}=fixture(t);
  const {default:cp}=await import('node:child_process');
  const {syncBuiltinESMExports}=await import('node:module');
  const {EventEmitter}=await import('node:events');
  let observed:string[]=[];
  t.mock.method(cp,'spawn',(_cmd:string,args:string[])=>{
    observed=args;
    const child=Object.assign(new EventEmitter(),{unref(){}});
    queueMicrotask(()=>child.emit('spawn'));
    return child;
  });
  syncBuiltinESMExports();
  try{
    const {spawn}=await import('node:child_process');
    assert.equal(spawn,cp.spawn);
    await reports.open();
    assert.deepEqual(observed,[reports.folder]);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});
