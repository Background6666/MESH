import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDshHostInstall } from './dsh-host-harness.ts';
import { StudioError } from './types.ts';
import type { AccountBinding, ModelExecution, ModelProgressEvent, ModelResponse } from './types.ts';

// This interface deliberately has no execution context, directories, history IDs,
// tool callbacks or fallback credentials. Only the trusted desktop registers a driver.
export type TextDriver = {
  accepts: (model: string) => boolean;
  catalog: () => Promise<string[]>;
  reply: (model: string, text: string, limit: number, signal?: AbortSignal, onProgress?: ModelExecution['onProgress']) => Promise<ModelResponse>;
};
export type TextGrant = {binding:AccountBinding; memberId:string; projectId:string; driver:TextDriver};
const accepts = (id:string) => /^deepseek-account\/[a-z0-9][a-z0-9_.-]{0,99}$/i.test(id) && id.startsWith('deepseek-account/');
const stopped = () => new StudioError('RUN_STOPPED','已取消本次纯文本请求。');
const unsupported = () => new StudioError('TEXT_UNAVAILABLE','当前 DSH 客户端无法加载无工具通道，请检查本机登录并刷新模型。未切换到其他账号或 API。');

type Output = {models?:string[]; error?:string; model?:string; answer?:string;input?:number;output?:number;cached?:number};
async function invoke(input: {op:'catalog'} | {op:'message';model:string;text:string;limit:number;metered:true},signal?:AbortSignal,onProgress?:ModelExecution['onProgress']) {
  if (signal?.aborted) throw stopped();
  const install = findDshHostInstall();
  if (!install) throw unsupported();
  const dir = mkdtempSync(join(tmpdir(),'mesh-text-'));
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE:'1', MESH_DSH_BUNDLE:install.entry };
  for (const key of ['USERPROFILE','HOMEDRIVE','HOMEPATH','LOCALAPPDATA','APPDATA','SYSTEMROOT','WINDIR','TEMP','TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  try {
    return await new Promise<Output>((resolve,reject)=>{
      const worker = fileURLToPath(new URL('./dsh-text-worker.mjs',import.meta.url));
      const child = spawn(install.exe,['--expose-internals',worker,'--mesh-text-worker'],{
        cwd:dir,env,windowsHide:true,stdio:onProgress?['pipe','pipe','ignore','ipc']:['pipe','pipe','ignore'],
      });
      let data='', failure:StudioError|undefined;
      const fail=(reason:StudioError)=>{failure ??= reason;child.kill();};
      const cancel=()=>fail(stopped());
      const timer=setTimeout(()=>fail(new StudioError('TEXT_TIMEOUT','DSH 纯文本请求超时，未自动重试。')),input.op==='catalog'?15000:300000);
      if (onProgress) {
        let chars=0, tokens=0;
        // Rebuild each event at the process boundary. Never relay worker objects.
        child.on('message',(message:unknown)=>{
          if (failure || !message || typeof message!=='object' || Array.isArray(message)) return;
          const event=message as ModelProgressEvent;
          let safe:ModelProgressEvent;
          if (event.kind==='activity' || event.kind==='reasoning') safe={kind:event.kind};
          else if (event.kind==='answer' && Number.isSafeInteger(event.chars) && event.chars>chars && event.chars<=128000) {
            chars=event.chars;
            safe={kind:'answer',chars};
          } else if (event.kind==='tokens' && Number.isSafeInteger(event.tokens) && event.tokens>tokens) {
            tokens=event.tokens;
            safe={kind:'tokens',tokens};
          } else return;
          try { Promise.resolve(onProgress(safe)).catch(()=>{}); }
          catch { /* Progress cannot interrupt the request or accounting. */ }
        });
      }
      child.stdout.setEncoding('utf8').on('data',(part:string)=>{
        if(data.length+part.length>800000) fail(unsupported());
        else data+=part;
      });
      child.on('error',()=>{failure=unsupported();});
      child.stdin.on('error',()=>{ /* close handles incomplete responses */ });
      child.once('close',code=>{
        clearTimeout(timer);
        signal?.removeEventListener('abort',cancel);
        if (failure || code !== 0) return reject(failure ?? unsupported());
        try {
          const out = JSON.parse(data);
          if (!out || typeof out !== 'object' || out.error === 'runtime') return reject(unsupported());
          resolve(out);
        } catch { reject(unsupported()); }
      });
      signal?.addEventListener('abort',cancel,{once:true});
      if (signal?.aborted) cancel();
      else child.stdin.end(JSON.stringify(input));
    });
  } finally {
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

export const dshText:TextDriver = {
  accepts,
  async catalog(){
    const result=await invoke({op:'catalog'});
    return Array.isArray(result.models) ? result.models.filter(id=>typeof id==='string' && accepts(id)) : [];
  },
  async reply(model,text,limit,signal,onProgress){
    if (!accepts(model)) throw unsupported();
    const value=await invoke({op:'message',model,text,limit:Math.min(65536,limit),metered:true},signal,onProgress);
    if (value.error==='selection') throw new StudioError('TEXT_MODEL_UNAVAILABLE','当前登录的 DSH 账号未提供所选模型。请刷新模型并重新选择。');
    // An incomplete stream can still be billed. The studio rejects empty answers after accounting.
    if (value.model!==model || value.error && value.error!=='response') throw unsupported();
    const answer = !value.error && typeof value.answer==='string' ? value.answer : '';
    return {answer,input:value.input??null,output:value.output??null,cached:value.cached??null,toolMode:'platform'};
  }
};
