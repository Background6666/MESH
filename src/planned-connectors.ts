// Planned, not wired: which kind of conversation MESH can offer with a given AI. No running code imports it. See
// MESH-PLANNED-INTEGRATIONS.md.
//
// A route is not permission. AgentChecks (src/agent-check.ts) and the project grant still decide whether an AI may run.
import type { AgentProfile } from './agent-check.ts';

export const sessionConnectors = {
  state: 'planned', enabled: false,
  reason: '规划中：还没有统一的会话接入和恢复。目前可以新建 MESH 会话，或让外部 AI 通过讨论连接加入小组讨论。',
} as const;

// start:     a new conversation.
// resume:    continue one the provider has stored.
// open_chat: join a chat that is already open in the provider's own app or website.
export type SessionWish = 'start' | 'resume' | 'open_chat';
export type SessionRoute =
  // MESH keeps the history and calls the AI one turn at a time (team_ai_sessions in src/team-ai.ts).
  | { route: 'mesh_session' }
  // The AI runs in its own app, which must support MCP, and joins the project discussion with a connector token
  // (src/team-store.ts). MESH does not start it.
  | { route: 'discussion' }
  // The provider reloads a stored session through its own documented interface.
  | { route: 'provider_session' }
  | { route: 'none'; reason: string };

// loadsSessions: the installed build itself reported that it can reload sessions (acpLoadsSessions). Never assume it.
export function sessionRoute(agent: Pick<AgentProfile, 'name' | 'refusal' | 'invocable'>, wish: SessionWish,
  loadsSessions = false, supportsDiscussion = false): SessionRoute {
  const none = (reason: string): SessionRoute => ({ route: 'none', reason });
  if (wish === 'open_chat') {
    return none('MESH 无法接入 ' + agent.name + ' 自己的应用或网页里已经打开的聊天。可以新建 MESH 会话，或让它通过讨论连接加入小组讨论。');
  }
  if (agent.refusal) return none(agent.refusal);
  if (wish === 'resume') {
    return loadsSessions ? { route: 'provider_session' } : none(agent.name + ' 没有可用的会话恢复接口，请新建 MESH 会话。');
  }
  if (agent.invocable) return { route: 'mesh_session' };
  return supportsDiscussion ? { route: 'discussion' }
    : none(agent.name + ' 尚无 MESH 可调用的适配器，也未确认支持 MESH 讨论连接。');
}

// ACP agents say in their initialize result whether they can reload a session. Anything but an explicit true is a no.
export function acpLoadsSessions(initialize: unknown): boolean {
  return (initialize as { agentCapabilities?: { loadSession?: unknown } } | null | undefined)?.agentCapabilities?.loadSession === true;
}
