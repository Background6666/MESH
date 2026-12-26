import { createHash } from 'node:crypto';
import type { Provider } from './types.ts';

// One completed, metered, tool-free response per run. No prompts, API
// credentials, provider-private message fields, or tool arguments are stored.
export type HeldReply = {
  key: string; text: string; at: number; modelId: string; provider: Provider;
  tag: string; callId: string; billing: 'api'|'local'|'subscription';
};

export function readonlyKey(scope: unknown, prompt: string, envelope: string): string {
  // Only the platform-generated event header changes between attempts.
  // Never strip timestamps or instructions in user-provided text.
  const body = prompt.startsWith(envelope) ? prompt.slice(envelope.length) : prompt;
  return createHash('sha256').update(JSON.stringify([scope,body])).digest('hex');
}

export function plainAnswer(text: string): boolean {
  return typeof text === 'string' && !!text.trim() && text.length <= 96_000
    && !/STUDIO_|<\s*(?:tool_call|function_call|[｜|]{2}DSML)|<<<|>>>/iu.test(text);
}

export function reusable(held: HeldReply, key: string, now = Date.now()): boolean {
  return !!key && held.key === key && now >= held.at && now-held.at <= 24*3600_000 && plainAnswer(held.text);
}
