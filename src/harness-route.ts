import type { CodexProjectBinding } from './types.ts';
// The one switch external.ts consults before running a CLI agent with native tools in a project-scoped run.
//
// Kept free of imports so external.ts and agent-harness.ts do not depend on each other. Nothing is registered by
// default: without a registered route, project-scoped native runs of Claude Code (any host) and Codex (Windows host)
// keep falling back to MESH platform tools. A registered route only reports ready for a provider after its last
// live preflight and evidence check passed (src/agent-harness.ts), and every call is checked again before it starts.
export type RoutedHarnessRun = {
  system: string;
  prompt: string;
  model: string;
  effort?: string | null;
  workDir: string;
  maxTurns?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  // Codex features.multi_agent; true only when MESH explicitly allowed native sub-agents for this run.
  isolatedCodexAccount?: CodexProjectBinding;
  allowNativeSubagents?: boolean;
};
export type RoutedHarnessResult = { answer: string; input: number | null; output: number | null; cached: number | null };
export type NativeHarnessRoute = {
  ready(provider: string): boolean;
  run(provider: string, input: RoutedHarnessRun): Promise<RoutedHarnessResult>;
};

let route: NativeHarnessRoute | null = null;

export function setNativeHarnessRoute(next: NativeHarnessRoute | null) {
  route = next;
}

export function nativeHarnessRoute(provider: string): NativeHarnessRoute | null {
  try {
    return route && route.ready(provider) ? route : null;
  } catch {
    return null;
  }
}

// ACP harness providers (DeepSeek Harness, MiniMax Code). They have no host execution path at all: without a
// registered route MESH reports them unavailable and never starts anything. writeBack=false runs them on a read-only
// (or empty) copy and discards their file changes; MESH's own platform tools then handle any change in the answer.
export type AcpHarnessRun = Omit<RoutedHarnessRun, 'workDir'> & { workDir: string | null; writeBack: boolean };
export type AcpHarnessAvailability = { state: 'ready' | 'sandbox' | 'not_installed' | 'manifest' | 'not_signed_in' | 'needs_probe';
  level: 'execute' | 'read_only' | 'refused'; reason: string };
export type AcpHarnessRoute = {
  availability(provider: string, signal?: AbortSignal): Promise<AcpHarnessAvailability>;
  catalog(provider: string, signal?: AbortSignal): Promise<{ catalogSource?: 'windows'; models: Array<{ id: string; name: string }>; currentModelId: string | null; agentName: string | null }>;
  run(provider: string, input: AcpHarnessRun): Promise<RoutedHarnessResult>;
  // Host-native harness route whose native tools may edit the authorized project copy directly (no MESH-Probe copy).
  nativeTools?(provider: string): boolean;
};

let acpRoute: AcpHarnessRoute | null = null;

export function setAcpHarnessRoute(next: AcpHarnessRoute | null) {
  acpRoute = next;
}

export function acpHarnessRoute(): AcpHarnessRoute | null {
  return acpRoute;
}
