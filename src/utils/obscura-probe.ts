import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { execa } from 'execa';
import { envEnum, envString } from './env.js';

/**
 * Locating and probing the optional Obscura sidecar.
 *
 * Obscura is never required: the server is complete with yt-dlp alone. When a
 * stealth build is on PATH (or named by YOUTUBE_MCP_OBSCURA_PATH) and the mode
 * is auto, it can warm a YouTube session on a bot check.
 */

const PROBE_TIMEOUT_MS = 10_000;

export const OBSCURA_MODES = ['auto', 'off'] as const;
export type ObscuraMode = (typeof OBSCURA_MODES)[number];

export interface ObscuraConfig {
  mode: ObscuraMode;
  /** Explicit binary path from YOUTUBE_MCP_OBSCURA_PATH, when set. */
  path?: string;
}

export interface ObscuraStatus {
  configured: ObscuraMode;
  installed: boolean;
  version?: string;
  /** Resolved binary path; not reported to clients. */
  binary?: string;
  probeFailed?: string;
}

export function readObscuraConfig(env: NodeJS.ProcessEnv = process.env): ObscuraConfig {
  const mode = envEnum('YOUTUBE_MCP_OBSCURA', OBSCURA_MODES, env) ?? 'auto';
  const path = envString('YOUTUBE_MCP_OBSCURA_PATH', env);
  return { mode, ...(path === undefined ? {} : { path }) };
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the binary from the explicit path or PATH; undefined when absent. */
export function locateObscura(config: ObscuraConfig): string | undefined {
  if (config.mode === 'off') return undefined;
  if (config.path !== undefined) return isExecutable(config.path) ? config.path : undefined;

  const processEnv = process.env;
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of (processEnv.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    for (const extension of extensions) {
      const candidate = join(dir, `obscura${extension}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

const FAILED_PROBE_TTL_MS = 60_000;

let cached: ObscuraStatus | undefined;
let cachedAt = 0;

/**
 * Probe `obscura --version`, cached like the yt-dlp preflight: a good answer
 * holds for the process, a failed one gets a short life.
 */
export async function probeObscura(options: { force?: boolean } = {}): Promise<ObscuraStatus> {
  if (
    cached !== undefined &&
    !options.force &&
    (cached.installed || Date.now() - cachedAt < FAILED_PROBE_TTL_MS)
  ) {
    return cached;
  }

  const config = readObscuraConfig();
  const binary = locateObscura(config);
  cachedAt = Date.now();

  if (binary === undefined) {
    cached = {
      configured: config.mode,
      installed: false,
      ...(config.mode === 'off' ? {} : { probeFailed: 'Obscura was not found on PATH.' }),
    };
    return cached;
  }

  let failed: boolean;
  let output = '';
  try {
    const result = await execa(binary, ['--version'], { timeout: PROBE_TIMEOUT_MS, reject: false });
    failed = result.failed;
    output = `${result.stdout}\n${result.stderr}`.trim();
  } catch {
    failed = true;
  }

  if (failed || output === '') {
    cached = {
      configured: config.mode,
      installed: false,
      binary,
      probeFailed: 'Obscura could not report its version.',
    };
    return cached;
  }

  const version = output.split('\n')[0]?.trim();
  cached = {
    configured: config.mode,
    installed: true,
    binary,
    ...(version === undefined || version === '' ? {} : { version }),
  };
  return cached;
}

/** Test seam for the process-wide probe cache. */
export function resetObscuraProbeCache(): void {
  cached = undefined;
  cachedAt = 0;
}
