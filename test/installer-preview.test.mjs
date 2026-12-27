import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, existsSync, rmSync, readFileSync, cpSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('installing a renamed ZIP preserves the prior project, run, instructions and external skills across restart', {timeout:90000}, async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'mesh beta 旧版 '));
  const root=join(tmp,'installed');
  const home=join(tmp,'MESH-main.local');
  const src=dirname(dirname(fileURLToPath(import.meta.url)));
  const download=join(tmp,'MESH-main (1)');
  const old=join(tmp,'MESH-main');
  const version=JSON.parse(readFileSync(join(src,'package.json'),'utf8')).version;
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  await new Promise(done=>probe.close(done));
  const url='http://127.0.0.1:'+port;
  const env={...process.env,MESH_BETA_PORT:String(port),LOCALAPPDATA:tmp,APPDATA:tmp,HOME:tmp,USERPROFILE:tmp};
  delete env.MESH_BETA_HOME;
  const children=new Set();
  t.after(async()=>{
    for(const child of children) await stop(child);
    rmSync(tmp,{recursive:true,force:true,maxRetries:5});
  });
  const files=['src','web','team-web','sandbox','package.json','start-beta.mjs','beta-upgrade.mjs','install-beta.mjs','Start-MESH.cmd','Install-MESH.cmd'];
  for(const entry of files){
    cpSync(join(src,entry),join(download,entry),{recursive:true});
    if (!entry.endsWith('.cmd')&&!['beta-upgrade.mjs','install-beta.mjs'].includes(entry))
      cpSync(join(src,entry),join(old,entry),{recursive:true});
  }
  const launch=(script,...args)=>{
    const child=spawn(process.execPath,[script,...args],{env,cwd:tmp,windowsHide:true,stdio:'pipe'});
    child.logs='';
    child.stdout.on('data',b=>child.logs+=b);
    child.stderr.on('data',b=>child.logs+=b);
    child.done=once(child,'exit');
    children.add(child);
    return child;
  };
  async function stop(child){
    if (child.exitCode===null && !child.signalCode) child.kill();
    await child.done;
    children.delete(child);
  }
  const ready=async child=>{
    for(let i=0;i<650;i++){
      if(child.logs.includes(url)&&child.logs.includes(home))return;
      if(child.exitCode!==null) break;
      await delay(55);
    }
    throw Error('No live Beta server. '+child.logs.slice(-800));
  };
  const api=async(path,data)=>{
    const r=await fetch(url+path,{method:data?'POST':'GET',headers:{Origin:url,'Content-Type':'application/json'},
      body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(5000)});
    if(!r.ok) throw Error('Beta request failed '+path+' '+r.status);
    return r.json();
  };
  let app=launch(join(old,'start-beta.mjs'));
  await ready(app);
  const prior=(await api('/api/health')).version;
  const project=await api('/api/projects',{name:'Saved project',goal:'Keep the history',
    seats:[{role:'GENERAL_LEADER',name:'Lead',modelId:'builtin-mock'}]});
  const path='/api/projects/'+project.id;
  await api(path+'/update',{instructions:'Keep the original controls'});
  const run=await api(path+'/runs',{prompt:'Remember sample 923',permissionLevel:'read_only'});
  for(let i=0;i<140 && (await api(path)).runs[0].state==='RUNNING';i++)await delay(55);
  assert.equal((await api(path)).runs[0].state,'COMPLETED');
  await stop(app);
  mkdirSync(join(home,'skills','example'),{recursive:true});
  writeFileSync(join(home,'skills','example','SKILL.md'),'Example skill');
  app=launch(join(download,'install-beta.mjs'),'--root',root,'--home',home);
  await ready(app);
  const verify=async()=>{
    const info=await api('/api/health');
    assert.equal(info.version,'v'+version);
    const x=await api(path);
    assert.equal(x.runs[0].id,run.id);
    assert.equal(x.runs[0].prompt,'Remember sample 923');
    assert.equal(x.project.instructions,'Keep the original controls');
    assert.equal(readFileSync(join(home,'skills','example','SKILL.md'),'utf8'),'Example skill');
    assert.equal(JSON.parse(readFileSync(join(root,'current.json'),'utf8')).home,home);
    assert.ok(!existsSync(download+'.local'));
    assert.ok(readdirSync(join(root,'backups')).some(x=>x.endsWith('.sqlite')));
  };
  await verify();
  const conflict=launch(join(download,'install-beta.mjs'),'--root',join(tmp,'other'),'--home',home,'--port',String(port===45901?45902:45901));
  assert.equal((await conflict.done)[0],1);
  assert.match(conflict.logs,/already in use/);
  await stop(app);
  app=launch(join(root,'install-beta.mjs'),'--start');
  await ready(app);
  await verify();
  await stop(app);
  t.diagnostic('Source '+prior+' → '+version+' with the same project, task, settings and external skills.');
});
