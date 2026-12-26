// Planned, not wired: rules for speaking to MESH from the phone, and for reaching the computer without the relay when
// that is possible. Nothing here records audio, opens a connection or handles a key, and no running code imports it.
// See MESH-PLANNED-INTEGRATIONS.md.

export const phoneVoice = {
  state: 'planned', enabled: false,
  reason: '规划中：手机端还没有语音输入。首版只会在手机支持离线听写时开放，不使用云端语音。',
} as const;
export const directTransport = {
  state: 'planned', enabled: false,
  reason: '规划中：手机和电脑之间还没有直连，仍使用现有的局域网或加密中继连接。',
} as const;

// ----- Voice -----
// Speech is turned into text on the phone or not at all. There is no cloud mode on purpose: it would first need its own
// notice about the provider, retention and cost.
export function voiceInput(phone: { permitted: boolean; onDevice: boolean }): { mode: 'on_device' } | { mode: 'text'; reason: string } {
  if (!phone.permitted) return { mode: 'text', reason: '没有麦克风或语音识别权限，请输入文字。' };
  if (!phone.onDevice) return { mode: 'text', reason: '这台手机不支持当前语言的离线听写，请输入文字。' };
  return { mode: 'on_device' };
}

// Only a confirmed draft may be submitted, and only as a task or a message. Approvals keep their own explicit action.
export type SpeechDraft = { state: 'listening' | 'review' | 'confirmed'; text: string };
export type SpeechEvent =
  // heard is a partial result; finished is the final one and ends listening.
  | { type: 'heard'; text: string }
  | { type: 'finished'; text: string }
  | { type: 'edited'; text: string }
  | { type: 'confirmed' };

// Returns null when the event does not apply. Results that arrive after listening ended are dropped, so the recognizer
// cannot change text a person has already read.
export function stepSpeech(draft: SpeechDraft, event: SpeechEvent): SpeechDraft | null {
  switch (event.type) {
    case 'heard':
      return draft.state === 'listening' ? { state: 'listening', text: event.text } : null;
    case 'finished':
      return draft.state === 'listening' ? { state: 'review', text: event.text } : null;
    case 'edited':
      return draft.state === 'listening' ? null : { state: 'review', text: event.text };
    case 'confirmed':
      return draft.state === 'review' && draft.text.trim() ? { state: 'confirmed', text: draft.text } : null;
  }
}

// ----- Transport -----
// peer: the key fingerprint the computer proved on this path, null until it has proved one.
export type Path = { up: boolean; encrypted: boolean; peer: string | null };
export type Route = {
  via: 'direct' | 'relay' | null;
  state: 'connected' | 'offline' | 'revoked';
  // Paths that answered without end-to-end encryption or as another computer. Report these even if the other path works.
  rejected: Array<'direct' | 'relay'>;
};

// Direct if it works, otherwise the relay, otherwise messages wait. A path is used only if it is end-to-end encrypted
// and the computer proved its paired identity on it, so falling back never means trusting less.
export function chooseRoute(pairing: { peer: string; revoked: boolean }, paths: { direct: Path; relay: Path }): Route {
  if (pairing.revoked) return { via: null, state: 'revoked', rejected: [] };
  const up = (['direct', 'relay'] as const).filter(name => paths[name].up);
  const via = up.find(name => paths[name].encrypted && paths[name].peer === pairing.peer) ?? null;
  const rejected = up.filter(name => !paths[name].encrypted || paths[name].peer !== pairing.peer);
  return { via, state: via ? 'connected' : 'offline', rejected };
}

// While the route changes, the same message can arrive on both paths. Each sender numbers its messages from 1 and the
// receiver remembers the last one it applied. On a gap it asks the sender to resend from last + 1.
export function receiveMessage(last: number, sequence: number): 'apply' | 'duplicate' | 'gap' {
  if (sequence <= last) return 'duplicate';
  return sequence === last + 1 ? 'apply' : 'gap';
}
