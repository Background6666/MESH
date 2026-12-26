import { StudioError } from './types.ts';
import type { Member } from './types.ts';

export type SeatControl = {
  mode: 'active' | 'paused' | 'fired' | 'replaced';
  replacementId?: string;
  notices?: string[];
};
export type SeatState = Record<string, SeatControl>;

export function enabled(states: SeatState | undefined, id: string) {
  return !states?.[id] || states[id].mode === 'active';
}

// One control set per run. Persistent decisions live in the existing checkpoint.
// No member is reassigned until its old attempt and write lock have unwound.
export class MemberControls {
  readonly running = new Map<string, AbortController>();
  private readonly listeners = new Set<() => void>();

  wake() {
    for (const resolve of this.listeners) resolve();
    this.listeners.clear();
  }

  changed() {
    return new Promise<void>(resolve => this.listeners.add(resolve));
  }

  apply(states: SeatState, members: Member[], member: Member, request: Record<string, unknown>) {
    const {action, replacementId} = request;
    const old = states[member.id] ?? {mode:'active'};
    if (member.role !== 'PARTICIPANT' || old.mode === 'fired' || old.mode === 'replaced') {
      throw new StudioError('INVALID_INPUT', '该岗位不可操作或本轮已被撤换。');
    }
    const note = typeof request.note === 'string' ? request.note.trim() : '';
    if (note.length > 600) throw new StudioError('INVALID_INPUT', '给成员的指示不能超过 600 字。');
    let next: SeatControl;
    let summary: string;
    if (action === 'warn' || action === 'query') {
      const prompt = action === 'warn' ? '请纠正执行方向，核实后再交付。' : '请简报已完成的工作、可核对证据和当前阻塞。';
      if ((old.notices?.length ?? 0) >= 4) throw new StudioError('BUSY','已有四条待送达指示。');
      next = {...old, notices:[...(old.notices ?? []),prompt+note]};
      summary = (action === 'warn' ? '警告' : '质询') + '已排队，随本轮下一次调用送达';
    } else if (action === 'resume' && old.mode === 'paused') {
      next = {...old,mode:'active'};
      summary = '已解除单人暂停，未完成的步骤将重新执行';
    } else if (action === 'pause' && old.mode === 'active') {
      next = {...old,mode:'paused'};
      summary = '已暂停派单，正在取消该成员的在途调用';
    } else if (action === 'replace' || action === 'fire') {
      const successor = members.find(m => m.id === (action === 'fire' ? member.leaderId : replacementId));
      if (!successor || successor.id===member.id || !enabled(states,successor.id)
        || (successor.role !== 'PARTICIPANT' && successor.role !== 'LEADER'
          && !(action==='fire' && successor.role==='GENERAL_LEADER'))) {
        throw new StudioError('INVALID_INPUT','请选择本项目本轮仍可用的执行者或负责人。');
      }
      next = {mode:action === 'fire' ? 'fired' : 'replaced', replacementId:successor.id};
      summary = '本轮不再派单，未完成的任务交给「'+successor.name+'」；保留已落盘的成果';
    } else {
      throw new StudioError('INVALID_INPUT', '未知操作或成员状态已变化，请刷新。');
    }
    states[member.id] = next;
    if (next.mode !== 'active') this.running.get(member.id)?.abort();
    this.wake();
    return {kind:'MEMBER_'+action.toUpperCase(), summary};
  }
}
