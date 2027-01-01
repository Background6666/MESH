import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
async function conversationDir(home:string) {
  let dir = home;
  for (const part of ['.gemini','antigravity-cli','conversations']) {
    dir = join(dir,part);
    const meta = await lstat(dir);
    if (!meta.isDirectory() || meta.isSymbolicLink()) return null;
  }
  return dir;
}
// NTFS file identifiers can differ beyond the precision of a JS number.
function fresh(meta:import('node:fs').BigIntStats, launched:number) {
  return meta.isFile() && !meta.isSymbolicLink() && meta.nlink === 1n &&
    meta.birthtimeMs >= BigInt(launched);
}
type Identity = Pick<import('node:fs').BigIntStats, 'dev'|'ino'|'birthtimeNs'>;
function sameFile(a:Identity,b:Identity) {
  return a.dev===b.dev && a.ino===b.ino && a.birthtimeNs===b.birthtimeNs;
}

// Some CLI builds publish only init/user_input until the answer begins.
// Read filesystem metadata only, never the conversation, prompt, DB or WAL bytes.
// File activity is advisory: no effect on delivery, process timers or retry policy.
export function agyWriteObserver(notify:(()=>void)|undefined, signal?:AbortSignal, home=homedir()) {
  const launched = Date.now();
  let id = '', closed = false, received = false;
  let identity:Identity|undefined;
  async function ownsSession(key:string) {
    if (!received || !identity || key!==id || signal?.aborted) return false;
    try {
      const dir=await conversationDir(home);
      if (!dir) return false;
      const meta=await lstat(join(dir,id+'.db'),{bigint:true});
      return fresh(meta,launched) && sameFile(identity,meta);
    } catch { return false; }
  }
  let pending: Promise<void>|undefined;
  let timer:ReturnType<typeof setInterval>|undefined;
  const prior = new Map<string,{mtime:bigint;size:bigint;ino:bigint}>();
  function close() {
    closed = true;
    if (timer) clearInterval(timer);
    signal?.removeEventListener('abort',close);
  }
  function sample() {
    return pending ??= scan().finally(()=>{ pending = undefined; });
  }
  async function scan() {
    if (closed || !id || signal?.aborted) return;
    try {
      const dir = await conversationDir(home);
      if (!dir) return close();
      let changed = false;
      for (const suffix of ['.db','.db-wal']) {
        const meta = await lstat(join(dir,id+suffix),{bigint:true}).catch(()=>null);
        if (closed || signal?.aborted) return;
        if (!meta) {
          if (suffix === '.db') {
            if (prior.has(suffix)) close();
            return;
          }
          prior.delete(suffix);
          continue;
        }
        if (!fresh(meta,launched)) return close();
        const prev = prior.get(suffix);
        if (suffix === '.db') {
          if (identity && !sameFile(identity,meta)) return close();
          if (meta.ino > 0n) identity ??= meta;
        }
        if (prev && prev.ino === meta.ino && meta.size > 0n &&
            (meta.mtimeNs > prev.mtime || meta.size > prev.size)) changed = true;
        prior.set(suffix,{mtime:meta.mtimeNs,size:meta.size,ino:meta.ino});
      }
      if (changed && !closed && !signal?.aborted) notify?.();
    } catch { /* A missing directory or unsupported filesystem is not a model error. */ }
  }
  return {
    observe(event:unknown, conversation:unknown) {
      if (closed || signal?.aborted) return;
      if (event === 'result') {
        received = conversation == null || conversation === id;
        return close();
      }
      if (event === 'init') {
        if (typeof conversation !== 'string' || !sessionId.test(conversation)
            || (id && id !== conversation)) return close();
        if (id) return;
        id = conversation;
        signal?.addEventListener('abort', close, {once:true});
        if (notify) {
          timer = setInterval(()=>void sample(),1500);
          timer.unref?.();
        }
        void sample();
      } else if (id && conversation != null && id !== conversation) close();
    },
    sample, close, ownsSession,
  };
}
