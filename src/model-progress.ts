import type { DatabaseSync } from 'node:sqlite';
import type { ModelProgressEvent } from './types.ts';

// Only counters and timestamps cross this boundary. Do not retain deltas, prompts,
// model reasoning, account details, arguments or provider diagnostics.
type Sample = {
  callId:string; memberId:string; provider:string; attempt:number;
  startedAt:number; lastReasoningAt?:number; lastClientAt:number|null; lastActivityAt:number|null; lastOutputAt:number|null;
  answerChars:number|null; outputTokens:number|null;
  finishedAt:number|null; errorCode:string|null;
};
type Live = { projectId:string; runId:string; sample:Sample; signal?:AbortSignal };
export const quietThresholdMs = 180_000;
export const freshOutputMs = 15_000;
const validCount = (n:unknown):n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
function safeCode(code:string) {
  return /^(?:MODEL_(?:OUTPUT_LIMIT|SESSION_RESUME|AUTH|OFFLINE|QUOTA|NOT_FOUND|TIMEOUT|RESPONSE|BUSY|CREDITS_REQUIRED|CLI|HTTP|CONNECTION)|RUN_STOPPED|TEXT_(?:TIMEOUT|RESPONSE|MODEL_UNAVAILABLE|UNAVAILABLE)|AGENT_UNVERIFIED|CLOUD_CALL_LIMIT)$/.test(code) ? code : 'OTHER';
}
function status(sample:Sample, now:number, active:boolean) {
  if (sample.errorCode === 'RUN_STOPPED') return 'stopped';
  if (sample.errorCode) return 'failed';
  if (sample.finishedAt !== null) return 'finished';
  if (!active) return 'interrupted';
  if (sample.lastReasoningAt != null && sample.lastReasoningAt > (sample.lastOutputAt ?? 0)
      && now - sample.lastReasoningAt < freshOutputMs) return 'reasoning';
  if (sample.lastOutputAt != null && now - sample.lastOutputAt < freshOutputMs) return 'generating';
  if (now - (sample.lastActivityAt ?? sample.startedAt) >= quietThresholdMs) return 'quiet';
  if (sample.lastClientAt != null && now - sample.lastClientAt < freshOutputMs) return 'client';
  return 'waiting';
}

export class ModelProgress {
  private readonly db:DatabaseSync;
  private readonly live = new Map<string,Live>();
  constructor(db:DatabaseSync) {
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS studio_model_progress (
      call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL, run_id TEXT NOT NULL, started_ms INTEGER NOT NULL,
      activity_ms INTEGER, client_ms INTEGER, output_ms INTEGER, chars INTEGER, tokens INTEGER, finished_ms INTEGER, error_code TEXT,
      PRIMARY KEY(call_id,attempt)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS studio_model_progress_run ON studio_model_progress(run_id,started_ms DESC);`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('studio_model_progress') WHERE name='client_ms'").get()) {
      db.exec('ALTER TABLE studio_model_progress ADD COLUMN client_ms INTEGER');
    }
  }

  start(projectId:string,runId:string,callId:string,memberId:string,provider:string,attempt:number,signal?:AbortSignal) {
    const sample:Sample={callId,memberId,provider,attempt,startedAt:Date.now(),lastClientAt:null,lastActivityAt:null,lastOutputAt:null,
      answerChars:null,outputTokens:null,finishedAt:null,errorCode:null};
    const live={projectId,runId,sample,signal};
    this.live.set(callId,live);
    let saved=sample.startedAt, initial=true;
    const checkpoint=()=>{
      try {
        this.db.prepare(`INSERT INTO studio_model_progress(call_id,attempt,run_id,started_ms,activity_ms,client_ms,output_ms,chars,tokens,finished_ms,error_code)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(call_id,attempt) DO UPDATE SET
          activity_ms=excluded.activity_ms,client_ms=excluded.client_ms,output_ms=excluded.output_ms,chars=excluded.chars,tokens=excluded.tokens,
          finished_ms=excluded.finished_ms,error_code=excluded.error_code`)
          .run(callId,attempt,runId,sample.startedAt,sample.lastActivityAt,sample.lastClientAt,sample.lastOutputAt,sample.answerChars,
            sample.outputTokens,sample.finishedAt,sample.errorCode);
      } catch { /* A diagnostic write must never cause a retry or lose a billable receipt. */ }
    };
    const report=(ev:ModelProgressEvent)=>{
      if (this.live.get(callId)!==live || signal?.aborted || !ev) return;
      if (ev.kind==='answer' && validCount(ev.chars) && ev.chars>(sample.answerChars??0)) sample.answerChars=ev.chars;
      else if (ev.kind==='tokens' && validCount(ev.tokens) && ev.tokens>(sample.outputTokens??0)) sample.outputTokens=ev.tokens;
      else if (ev.kind==='client_write') {
        if (provider !== 'antigravity') return;
      } else if (ev.kind!=='activity' && ev.kind!=='reasoning') return;
      const now=Date.now();
      if(ev.kind==='client_write') sample.lastClientAt=now;
      else sample.lastActivityAt=now;
      if(ev.kind==='reasoning') sample.lastReasoningAt=now;
      if(ev.kind==='answer' || ev.kind==='tokens') sample.lastOutputAt=now;
      if(now-saved>=10_000 || (initial && sample.lastOutputAt!=null)) {
        initial=false; saved=now; checkpoint();
      }
    };
    const finish=(error?:string,answer?:string,tokens?:number|null)=>{
      if(this.live.get(callId)!==live) return;
      if (!error && !signal?.aborted) {
        if (typeof answer === 'string' && answer) report({kind:'answer',chars:Array.from(answer).length});
        if (validCount(tokens)) report({kind:'tokens',tokens});
      }
      sample.errorCode=signal?.aborted?'RUN_STOPPED':error?safeCode(error):null;
      sample.finishedAt=Date.now();
      this.live.delete(callId);
      checkpoint();
    };
    return {report,finish};
  }

  forRun(projectId:string,runId:string,limit=6) {
    const now=Date.now();
    const current=[...this.live.values()].filter(x=>x.projectId===projectId && x.runId===runId);
    const history=this.db.prepare(`SELECT p.call_id callId,c.member_id memberId,c.provider,p.attempt,
      p.started_ms startedAt,p.activity_ms lastActivityAt,p.client_ms lastClientAt,p.output_ms lastOutputAt,p.chars answerChars,
      p.tokens outputTokens,p.finished_ms finishedAt,p.error_code errorCode
      FROM studio_model_progress p JOIN calls c ON p.call_id=c.id WHERE p.run_id=? AND c.project_id=?
      ORDER BY p.started_ms DESC,p.attempt DESC LIMIT ?`).all(runId,projectId,limit+current.length) as unknown as Sample[];
    const rows=current.map(v=>({...v.sample,status:v.signal?.aborted?'stopped':status(v.sample,now,true)}));
    const previous=history.filter(s=>!current.some(x=>x.sample.callId===s.callId && x.sample.attempt===s.attempt))
      .slice(0,limit).map(s=>({...s,status:status(s,now,false)}));
    return [...rows,...previous];
  }
}
