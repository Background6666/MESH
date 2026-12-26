import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function freePort() {
  const probe=createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const addr=probe.address();
  await new Promise<void>(resolve=>probe.close(()=>resolve()));
  assert.ok(addr && typeof addr==='object');
  return addr.port;
}

test('portable desktop beta keeps projects across two boots without touching the host profile', {timeout:60000}, async()=>{
  const temp=mkdtempSync(join(tmpdir(),'mesh beta 体验-'));
  const home=join(temp,'local');
  const port=await freePort();
  const url='http://127.0.0.1:'+port;
  const launch=async () => {
    const child=spawn(process.execPath,[fileURLToPath(new URL('../start-beta.mjs',import.meta.url))],{
      windowsHide:true, cwd:temp, stdio:'pipe',
      env:{...process.env, MESH_BETA_PORT:String(port), MESH_BETA_HOME:home,
        AI_STUDIO_HOME:join(temp,'wrong'), AI_STUDIO_PORT:'41842',
        APPDATA:temp, LOCALAPPDATA:temp, HOME:temp, USERPROFILE:temp}
    });
    let logs='';
    child.stdout.on('data',b=>logs+=b);
    child.stderr.on('data',b=>logs+=b);
    const exited=once(child,'exit');
    const close=async()=>{ if(child.exitCode===null && child.signalCode===null) child.kill(); await exited; };
    for(let i=0;i<300;i++){
      if(logs.includes(url) && logs.includes(home)) return close;
      if(child.exitCode!==null) break;
      await delay(50);
    }
    await close();
    throw Error('Beta service failed to start: '+logs.slice(-600));
  };
  async function api(path:string,data?:unknown) {
    const res=await fetch(url+path,{method:data?'POST':'GET',headers:{Origin:url,'Content-Type':'application/json'},
      body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(5000)});
    if(!res.ok) throw Error(path+' '+res.status+' '+(await res.text()).slice(0,200));
    return res.json();
  }
  let close:(()=>Promise<void>)|undefined;
  try{
    close=await launch();
    const health=await api('/api/health');
    assert.ok(health.ok && health.port===port);
    const page=await (await fetch(url)).text();
    assert.match(page,/studio\.js/);
    const initial=await api('/api/state');
    assert.equal(initial.projects.length,0);
    const project=await api('/api/projects',{name:'本地验证',goal:'检查会话保存',
      seats:[{role:'GENERAL_LEADER',name:'主理人',modelId:'builtin-mock'}]});
    const path='/api/projects/'+project.id;
    const run=await api(path+'/runs',{prompt:'保留项目代号松柏。',permissionLevel:'read_only'});
    for(let i=0;i<100;i++){
      if((await api(path)).runs[0].state!=='RUNNING') break;
      await delay(60);
    }
    assert.equal((await api(path)).runs[0].state,'COMPLETED');
    await close();
    close=await launch();
    const restored=await api(path);
    assert.equal(restored.runs[0].id,run.id);
    assert.match(restored.runs[0].prompt,/松柏/);
    assert.equal(restored.runs[0].state,'COMPLETED');
    assert.ok(existsSync(join(home,'studio.sqlite')));
    assert.ok(!existsSync(join(temp,'wrong')));
  } finally {
    if(close) await close();
    rmSync(temp,{force:true,recursive:true,maxRetries:3});
  }
});
