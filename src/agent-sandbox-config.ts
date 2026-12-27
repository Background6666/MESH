const distroPattern = /^wsl:([A-Za-z0-9._-]{1,64})$/;

// Windows installs provision MESH-Probe as the dedicated isolation runtime. Use it by default when the
// operator has not set MESH_AGENT_SANDBOX; every use still runs the driver's full live preflight. An explicit
// value selects another distro, while "off" or an empty value disables sandbox discovery.
export function agentSandboxConfig(env: Record<string, string | undefined> = process.env, platform = process.platform) {
  const configured = env.MESH_AGENT_SANDBOX;
  if (configured === '' || configured === 'off') return { state: 'disabled', distro: null } as const;
  if (platform !== 'win32') return { state: 'unsupported', distro: null } as const;
  const distro = configured === undefined ? 'MESH-Probe' : distroPattern.exec(configured)?.[1];
  return distro ? { state: 'configured', distro } as const : { state: 'invalid_config', distro: null } as const;
}

export function agentSandboxDistro(env: Record<string, string | undefined> = process.env, platform = process.platform) {
  return agentSandboxConfig(env, platform).distro;
}
