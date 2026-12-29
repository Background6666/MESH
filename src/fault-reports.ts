import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {arch,platform,release,totalmem,availableParallelism} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import manifest from '../package.json' with {type:'json'};
import {buildDiagnosticExport,safeDiagnosticCode} from './diagnostic-export.ts';
import {StudioError} from './types.ts';
import type {Studio} from './studio.ts';

type Kind='crash'|'server'|'task'|'browser';
type Entry={id:string;kind:Kind;at:string;code:string;unread:boolean};
const heading:Record<Kind,string>={crash:'程序崩溃',server:'服务错误',task:'任务故障',browser:'界面脚本异常'};
const maxReports=50, maxBytes=96*1024;
const filePattern=/^MESH-(\d{8}T\d{9}Z)-(crash|server|task|browser)-([A-Z][A-Z0-9_]{0,60})-([a-f0-9]{32})\.txt$/;
const digest=(s:string)=>createHash('sha256').update(s).digest('hex').slice(0,32);
const sources=dirname(fileURLToPath(import.meta.url));
const web=join(sources,'..','web');
function shipped(dir:string,extension:string) {
  try {return new Set(readdirSync(dir).filter(f=>/^[a-z0-9.-]+$/i.test(f) && f.endsWith(extension)));} catch {return new Set<string>();}
}
const serverFiles=shipped(sources,'.ts'), browserFiles=shipped(web,'.js');
const validLine=(n:unknown)=>Number.isSafeInteger(n) && Number(n)>0 && Number(n)<=10000000;
const faultNames=['TypeError','RangeError','SyntaxError','ReferenceError','URIError','AggregateError','Error'];

// Do not serialize error messages, request paths, raw stacks, function names, project names or prompts.
function errorType(e:unknown) {
  if (e instanceof StudioError) return 'StudioError';
  if (e instanceof Error) return faultNames.includes(e.name) ? e.name : 'Error';
  return e==null?'未提供':'非 Error 对象';
}
function frames(e:unknown) {
  const lines:string[]=[];
  if (!(e instanceof Error)) return lines;
  try {
    for(const line of String(e.stack||'').split('\n').slice(1,32)) {
      const m=/^\s*at (?:.*?\()?((?:file:\/\/\/|[A-Za-z]:[\\/]|\/).*?):(\d{1,8}):(\d{1,8})\)?\s*$/.exec(line);
      if(!m || !validLine(+m[2]) || !validLine(+m[3])) continue;
      const f=m[1].startsWith('file:') ? fileURLToPath(m[1]) : resolve(m[1]);
      if(dirname(f)!==sources || !serverFiles.has(basename(f))) continue;
      lines.push('    at src/'+basename(f)+':'+m[2]+':'+m[3]);
      if(lines.length===12)break;
    }
  } catch { /* A malformed stack is not a second fault. */ }
  return lines;
}
function systemDetails(){
  const osVersion=/^[0-9.]+/.test(release()) ? release().match(/^[0-9.]+/)![0].slice(0,24) : 'unknown';
  return ['MESH 版本    v'+manifest.version, '运行环境     Node.js '+process.version,
    '操作系统     '+platform()+' '+osVersion+' / '+arch(),
    '可用处理器   '+availableParallelism()+'    系统内存 '+(totalmem()/1073741824).toFixed(1)+' GiB'];
}

const descriptions:Record<string,string>={
  PROMPT_TOO_LONG:'当前预算档位的输入空间不足。请缩短任务说明、引用项目文件或调整档位后重试。',
  DEADLINE:'任务已到截止时间，当前轮次未交付完整结果。',
  MODEL_AUTH:'模型账号授权失败，请检查对应客户端的登录状态。',
  MODEL_BUSY:'模型服务繁忙或受到速率限制。', MODEL_QUOTA:'模型额度受限，请核对额度窗口。',
  MODEL_TIMEOUT:'模型调用超时。',TEXT_TIMEOUT:'纯文本调用超时。', MODEL_OFFLINE:'模型客户端不可用。',
  MODEL_OUTPUT_LIMIT:'模型返回触及输出上限。',MODEL_SESSION_RESUME:'会话接续失败或回执不一致。',
  MODEL_RESPONSE:'未收到符合要求的模型回复。',MODEL_CONNECTION:'模型连接失败。',
  AGENT_UNVERIFIED:'当前客户端尚未通过对应权限的验证。', MODEL_CREDITS_REQUIRED:'客户端报告额度或余额不足。',
  UNCAUGHT_EXCEPTION:'桌面服务发生未捕获异常，进程即将退出。',
  UNHANDLED_REJECTION:'异步操作失败，拒绝未被处理导致进程退出。',
  SERVER_ERROR:'本机服务处理请求时发生未预期的异常。', STARTUP_ERROR:'桌面服务未能正常启动。',
  UI_ERROR:'桌面界面出现未处理的脚本异常。', INTERRUPTED:'重新启动时发现上一次运行意外中断。',
};
function seconds(ms:number|null){return ms==null?'未知':(ms/1000).toFixed(3)+' 秒';}
function versionOf(studio:Studio,provider:string) {
  try {
    const row=studio.store.db.prepare("SELECT json_extract(inventory,'$.version') AS v FROM studio_agent_checks WHERE provider=? AND state='done' ORDER BY created_at DESC LIMIT 1").get(provider);
    const match=String(row?.v??'').slice(0,120).match(/\b\d{1,4}\.\d{1,4}\.\d{1,6}\b/);
    return match?.[0]??'未记录';
  } catch {return '未记录';}
}

export class FaultReports {
  readonly folder:string;
  private lastBrowserAt=0;
  constructor(home:string){this.folder=resolve(home,'crash-reports');}
  private ensure(){
    if(!existsSync(this.folder)) mkdirSync(this.folder,{mode:0o700,recursive:true});
    const st=lstatSync(this.folder);
    if(!st.isDirectory() || st.isSymbolicLink() || dirname(realpathSync(this.folder))!==realpathSync(dirname(this.folder)))
      throw new Error('Invalid report directory');
  }
  private entries(){
    this.ensure();
    const rows:Array<Entry & {filename:string}>=[];
    for(const filename of readdirSync(this.folder)) {
      const m=filePattern.exec(filename);
      if(!m)continue;
      const [,stamp,kind,code,id]=m;
      const iso=stamp.replace(/^(....)(..)(..)T(..)(..)(..)(...)Z$/,'$1-$2-$3T$4:$5:$6.$7Z');
      if(!Number.isFinite(Date.parse(iso))) continue;
      const path=join(this.folder,filename);
      try {
        const st=lstatSync(path);
        if(!st.isFile() || st.nlink!==1 || st.size>maxBytes || st.isSymbolicLink())continue;
        rows.push({filename,id,kind:kind as Kind,code,at:iso,unread:kind==='crash'&&!existsSync(path+'.seen')});
      } catch { /* File removed while enumerating. */ }
    }
    return rows.sort((a,b)=>b.at.localeCompare(a.at));
  }
  list(){
    try {return {reports:this.entries().slice(0,maxReports).map(({filename,...row})=>row),available:true};}
    catch {return {reports:[],available:false};}
  }
  private verified(filename:string,id:string){
    const path=join(this.folder,filename);
    const st=lstatSync(path);
    if(!st.isFile() || st.isSymbolicLink() || st.nlink!==1 || st.size>maxBytes) throw Error();
    const text=readFileSync(path,'utf8');
    if(digest(text)!==id || !text.startsWith('---- MESH '))throw Error();
    return text;
  }
  read(id:unknown){
    try {
      const row=this.entries().find(x=>x.id===id);
      if(row)return {filename:row.filename,text:this.verified(row.filename,row.id)};
    } catch { /* No filesystem information in responses. */ }
    throw new StudioError('INVALID_INPUT','故障报告已移除、被更改或无法读取。');
  }
  ack(id:unknown){
    const {filename}=this.read(id);
    const seen=join(this.folder,filename+'.seen');
    try {if(filename.includes('-crash-')&&!existsSync(seen))writeFileSync(seen,'',{flag:'wx',mode:0o600});}
    catch {if(!existsSync(seen))throw new StudioError('INVALID_INPUT','无法标记故障报告。');}
    return {ok:true};
  }
  async open(){
    try {
      this.ensure();
      const exe=platform()==='win32'?join(process.env.SystemRoot || 'C:\\Windows','explorer.exe'):platform()==='darwin'?'/usr/bin/open':'xdg-open';
      await new Promise<void>((ok,fail)=>{
        const child=spawn(exe,[this.folder],{stdio:'ignore',windowsHide:true,detached:true});
        child.once('error',fail);child.once('spawn',()=>{child.unref();ok();});
      });
      return {ok:true};
    }catch{throw new StudioError('INVALID_INPUT','无法打开故障报告目录。');}
  }
  private persist(kind:Kind,code:string,type:string,stack:string[],context:string[]=[]):Entry|null {
    try {
      this.ensure();
      const at=new Date().toISOString();
      const lines=['---- MESH '+heading[kind]+'报告 ----','',
        '时间（UTC）  '+at,'故障编号     '+randomUUID(),'错误代码     '+code,'异常类型     '+type,
        '说明         '+(descriptions[code]??'运行未能正常完成。请结合下方阶段和事件排查。'),
        ...context,'','---- 调用栈（仅应用源码位置） ----',
        ...(stack.length?stack:['未捕获可用的应用调用栈。任务到期或被拦截不代表程序崩溃。']),
        '','---- 运行环境 ----',...systemDetails(),'',
        '本机脱敏报告，未包含原始异常消息、账号、密钥、提示词、回答正文或绝对路径。',''];
      const text=lines.join('\r\n');
      if(Buffer.byteLength(text)>maxBytes)return null;
      const id=digest(text),filename='MESH-'+at.replace(/[-:.]/g,'')+'-'+kind+'-'+code+'-'+id+'.txt';
      if(!filePattern.test(filename))return null;
      writeFileSync(join(this.folder,filename),text,{flag:'wx',mode:0o600});
      try {
        for(const row of this.entries().filter(row=>row.id!==id).slice(maxReports-1)) {
          this.verified(row.filename,row.id);
          const path=join(this.folder,row.filename);
          unlinkSync(path);
          const seen=path+'.seen';
          if(existsSync(seen) && lstatSync(seen).isFile() && lstatSync(seen).size===0)unlinkSync(seen);
        }
      }catch{ /* A locked report must not break capture. */ }
      return {id,kind,code,at,unread:kind==='crash'};
    } catch {return null;}
  }
  capture(kind:'crash'|'server',error:unknown,origin?:'uncaughtException'|'unhandledRejection'|'startup'){
    try {
      const code=origin==='startup'?'STARTUP_ERROR':kind==='server'?'SERVER_ERROR':
        origin==='unhandledRejection'?'UNHANDLED_REJECTION':'UNCAUGHT_EXCEPTION';
      return this.persist(kind,code,errorType(error),frames(error));
    } catch {return null;}
  }
  browser(input:Record<string,unknown>){
    if(Date.now()-this.lastBrowserAt<30000)return;
    const file=typeof input.file==='string' ? input.file : '';
    const valid=browserFiles.has(file) && validLine(input.line) && validLine(input.column);
    const type=typeof input.type==='string' && faultNames.includes(input.type) ? input.type : 'Error';
    this.lastBrowserAt=Date.now();
    this.persist('browser','UI_ERROR',type,valid?['    at web/'+file+':'+input.line+':'+input.column]:[]);
  }
  monitor(){
    const handler=(error:Error,origin:'uncaughtException'|'unhandledRejection')=>{this.capture('crash',error,origin);};
    process.on('uncaughtExceptionMonitor',handler);
    return ()=>{process.off('uncaughtExceptionMonitor',handler);};
  }
  preflight(error:unknown,tier:string,chars:number,limit:number){
    if(!['lean','standard','deep'].includes(tier)||!Number.isSafeInteger(chars)||!Number.isSafeInteger(limit))return;
    this.persist('task','PROMPT_TOO_LONG','StudioError',frames(error),[
      '','---- 启动前检查 ----','阶段         未创建运行，未调用模型',
      '预算档位     '+tier,'任务字符     '+chars+'    上限 '+limit+'    超出 '+(chars-limit)+'（UTF-16 计数）']);
  }
  task(studio:Studio,projectId:string,runId:string,error?:unknown){
    try {
      const run=buildDiagnosticExport(studio,projectId,runId).runs[0];
      const pause=run.checkpoint?.pauseKind;
      if(!['PAUSED','FAILED','INTERRUPTED'].includes(run.status) ||
        (run.status==='PAUSED' && (pause==='USER'||pause==='APPROVAL')))return null;
      const last=run.calls.at(-1), progress=last?.progress.at(-1);
      const deadline=pause==='DEADLINE' && run.status==='PAUSED';
      const known=error instanceof StudioError ? safeDiagnosticCode(error.code) : null;
      const code=run.status==='INTERRUPTED'?'INTERRUPTED':deadline?'DEADLINE':
        known && known!=='OTHER'?known:last?.errorCode || pause || 'UNEXPECTED';
      const details=['','---- 任务现场 ----',
        '停止阶段     '+(run.checkpoint?.phase??'未知')+'    状态 '+run.status+'    检查点 '+(pause??'无'),
        '调用次数     '+run.counts.calls+'    重试 '+run.counts.retries+'    失败 '+run.counts.failedCalls,
        '待审批数     '+run.counts.pending];
      if(deadline) {
        details.push(progress?.chars ? '收到部分正文，截止时本轮未交完。':progress?'截至到期未记录到本次调用的可见正文。':'到期时没有可用的模型进度。');
      }
      if(last) {
        details.push('最近调用     '+last.provider+'    客户端上次检测版本 '+versionOf(studio,last.provider));
        if(deadline && last.status==='RUNNING')details.push('记录于截止瞬间，客户端还在退出，调用状态尚未结算。');
        if(last.errorCode)details.push('调用错误     '+last.errorCode);
        if(progress) {
          details.push('正文字符     '+(progress.chars??'未记录')+'    输出 Token '+(progress.outputTokens??'未记录'));
          details.push('调用开始     +'+seconds(progress.atMs)+'    最后本地更新 '+seconds(progress.lastClientWriteMs)+'    最后输出信号 '+seconds(progress.lastOutputMs));
        }
      }
      const timing=studio.store.db.prepare(`SELECT r.started, json_extract(c.state_json,'$.deadlineAt') AS deadline
        FROM studio_runs r JOIN studio_checkpoints c ON c.run_id=r.id WHERE r.id=? AND r.project_id=?`).get(runId,projectId);
      const limit=Date.parse(String(timing?.deadline))-Date.parse(String(timing?.started));
      if(Number.isSafeInteger(limit) && limit>0) {
        details.push('本轮时限     '+seconds(limit));
        if(progress?.atMs!=null)details.push('调用时剩余   '+seconds(limit-progress.atMs));
        if(progress?.lastOutputMs!=null)details.push('最后输出信号距截止 '+seconds(limit-progress.lastOutputMs)+'（可能来自正文或用量更新）');
      }
      if(run.calls.length){
        details.push('','---- 最近模型调用（相对本轮开始） ----');
        for(const c of run.calls.slice(-8))details.push('+'+seconds(c.atMs)+'  '+c.provider+'  '+c.status+'  '+(c.errorCode??'')+'  尝试 '+c.attempts+' 次');
      }
      details.push('','---- 最近事件（相对本轮开始） ----');
      for(const e of run.events.slice(-32))details.push('+'+seconds(e.atMs)+'  '+e.kind+
        (e.errorCode?'  '+e.errorCode:'')+(e.contextMs!=null?'  上下文 '+e.contextMs+' ms / 技能 '+e.skillsMs+' ms':''));
      return this.persist('task',code,errorType(error),frames(error),details);
    } catch {
      return this.persist('task','UNEXPECTED','任务诊断不可用',[],['部分历史记录无法读取。']);
    }
  }
}
