import { createHash } from 'node:crypto';
import type { Account } from './accounts.ts';
import type { AccountBinding, Model, ModelResponse, Provider } from './types.ts';

// One completed, metered, tool-free response per run. No prompts, API
// credentials, provider-private message fields, or tool arguments are stored.
export type HeldReply = {
  key: string; text: string; at: number; modelId: string; provider: Provider;
  tag: string; callId: string; billing: 'api'|'local'|'subscription';
  backup?: boolean;
};

type BackupContext = {
  model: Model | undefined;
  accounts: Account[];
  bindings: AccountBinding[];
  automatic: boolean;
};

export function readonlyKey(scope: unknown, prompt: string, envelope: string, backup?: BackupContext): string {
  if (backup) {
    // Metering precedes switchSlot, and a manual resume clears the active slot.
    // Only accept a uniquely identifiable executor under the same routing rules.
    const { model, accounts, bindings, automatic } = backup;
    if (!model) return '';
    const matches = accounts.filter(a => a.providerId === model.provider && a.models.some(m =>
      m.id === model.model || Object.values(m.variants ?? {}).includes(model.model)));
    if (matches.length !== 1) return '';
    const { id, quotaPoolId, billingType, port, models } = matches[0];
    scope = [scope, 'backup', model, id, quotaPoolId, billingType, port, models, bindings, automatic];
  }
  // Only the platform-generated event header changes between attempts.
  // Never strip timestamps or instructions in user-provided text.
  const body = prompt.startsWith(envelope) ? prompt.slice(envelope.length) : prompt;
  return createHash('sha256').update(JSON.stringify([scope,body])).digest('hex');
}

export function plainAnswer(text: string, reply?: ModelResponse, textChat = false): boolean {
  if (typeof text !== 'string' || !text.trim() || text.length > 96_000) return false;
  if (reply && ((reply.toolMode ?? 'platform') !== 'platform' || reply.sessionId || reply.sessionResumed
    || reply.toolCallIds?.length)) return false;
  const message = reply?.assistantMessage;
  if (message && (message.role !== 'assistant' || typeof message.content !== 'string' || message.content.trim() !== text.trim()
    || Object.keys(message).some(field => !['role', 'content', 'reasoning_content'].includes(field)))) return false;
  // A text-only coding answer can contain JavaScript unsigned shifts. Keep the cache stricter.
  return (textChat || !text.includes('>>>')) && !/STUDIO_|<<<|<\s*(?:tool[_-]?(?:call|use)|function[_-]?call|invoke\b|[｜|]{2}DSML)/iu.test(text)
    && !/["'](?:tool_?calls?|tool_?use|function_?call)["']\s*:|["']type["']\s*:\s*["'](?:tool_use|tool_call|function_call)["']/iu.test(text);
}

export function reusable(held: HeldReply, key: string, now = Date.now()): boolean {
  return !!key && held.key === key && now >= held.at && now-held.at <= 24*3600_000 && plainAnswer(held.text);
}
