import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { formatPreflightReport, runPreflight } from '../utils/preflight.js';
import { runSessionPreflight } from '../utils/pot-preflight.js';
import { readStoreHealth, storeFailsHealth } from '../utils/store-health.js';
import { probeWhisper, type WhisperStatus } from '../utils/whisper.js';
import { pacerState } from '../utils/ytdlp-pacer.js';
import { concurrencyState } from '../utils/ytdlp.js';
import { describeYtDlpEnv, readYtDlpEnv } from '../utils/ytdlp-env.js';
import { probeObscura } from '../utils/obscura-probe.js';
import { hasObscuraSession } from '../utils/obscura-session.js';
import { toolResult } from '../utils/format.js';
import { z } from 'zod';
import { binaryStatusSchema } from '../schemas.js';

export const checkHealthSchema = {};

export const checkHealthOutputSchema = {
  ok: z.boolean(),
  ytDlp: binaryStatusSchema,
  ffmpeg: binaryStatusSchema,
  whisper: z
    .object({
      installed: z.boolean(),
      version: z.string().optional(),
      modelConfigured: z.boolean().describe('Whether YOUTUBE_MCP_WHISPER_MODEL is set'),
      modelFound: z.boolean().describe('Whether that path is a readable file'),
    })
    .describe(
      'Local transcription, which enables transcribe_video. Optional: never fails `ok`. ' +
        'The model path is not reported.'
    ),
  concurrency: z.object({
    active: z.number().int(),
    queued: z.number().int(),
    limit: z.number().int().describe('The level in force now, which throttling can lower'),
    ceiling: z.number().int().describe('The configured maximum the level never exceeds'),
    cooldownMs: z.number().int().describe('How long new spawns are being held back'),
    circuitOpen: z.boolean().describe('True when repeated refusals have paused requests entirely'),
  }),
  cookies: z
    .enum(['file', 'browser', 'none'])
    .describe('Which kind of yt-dlp cookies are configured; never the value'),
  proxy: z.boolean().describe('Whether yt-dlp is configured to use a proxy'),
  session: z
    .object({
      potProviders: z.array(z.string()).describe('Usable PO token providers yt-dlp reports'),
      jsRuntimes: z.array(z.string()).describe('Usable JS challenge runtimes yt-dlp reports'),
      impersonateTargets: z.array(z.string()).describe('Usable --impersonate targets'),
      probeFailed: z.string().optional(),
    })
    .describe(
      'What yt-dlp can prove about its own session capabilities. Reported, never used to ' +
        'fail `ok`: a missing PO token provider does not predict a blocked player plane, ' +
        'and a health check that cries wolf gets ignored.'
    ),
  store: z
    .object({
      enabled: z.boolean(),
      exists: z.boolean(),
      storeVersion: z.number().int().optional(),
      sizeBytes: z.number().int(),
      walBytes: z
        .number()
        .int()
        .describe('A -wal file that never shrinks means a reader is pinning it'),
      integrity: z.enum(['ok', 'failed', 'unchecked']),
      channels: z.number().int(),
      videos: z.number().int(),
      comments: z.number().int(),
      error: z.string().optional(),
    })
    .describe(
      'The harvested store. A missing store does not fail `ok` — a fresh install has none. ' +
        'A failed integrity check, or a version this build does not understand, does.'
    ),
  obscura: z.object({
    configured: z.enum(['auto', 'off']),
    installed: z.boolean(),
    version: z.string().optional(),
    sessionCached: z.boolean().describe('Whether a fresh Obscura YouTube cookie jar is on disk'),
  }),
};

/**
 * Diagnostics for the two external binaries everything here depends on.
 *
 * When yt-dlp is missing or stale every other tool fails in a way that looks
 * like "YouTube is broken"; this turns that into one readable answer.
 */
function describeWhisper(status: WhisperStatus): string {
  if (!status.installed) return 'whisper.cpp: not installed (optional, enables transcribe_video)';
  const version = status.version ?? 'unknown';
  if (status.modelPath === undefined) {
    return `whisper.cpp: ${version}, no model (set YOUTUBE_MCP_WHISPER_MODEL)`;
  }
  return status.modelFound
    ? `whisper.cpp: ${version}, model ready`
    : `whisper.cpp: ${version}, model not found (check YOUTUBE_MCP_WHISPER_MODEL)`;
}

export async function checkHealthHandler(): Promise<CallToolResult> {
  const [report, capabilities, store, whisper, obscura] = await Promise.all([
    runPreflight({ force: true }),
    runSessionPreflight(),
    readStoreHealth(),
    probeWhisper(),
    probeObscura(),
  ]);
  const { active, queued, limit, ceiling } = concurrencyState();
  const pacer = pacerState();
  const session = readYtDlpEnv();
  const sessionCached = hasObscuraSession();

  const available = (entries: { name: string; available: boolean }[]): string[] =>
    entries.filter((entry) => entry.available).map((entry) => entry.name);
  const potProviders = available(capabilities.potProviders);
  const jsRuntimes = available(capabilities.jsRuntimes);

  const lines = [
    formatPreflightReport(report),
    describeWhisper(whisper),
    '',
    `yt-dlp concurrency: ${String(active)}/${String(limit)} active, ${String(queued)} queued` +
      (pacer.circuitOpen
        ? ' — requests paused after repeated refusals'
        : pacer.cooldownMs > 0
          ? ` — cooling down for ${String(Math.ceil(pacer.cooldownMs / 1000))}s`
          : ''),
    describeYtDlpEnv(session),
    `Obscura: ${
      obscura.configured === 'off'
        ? 'disabled (YOUTUBE_MCP_OBSCURA=off)'
        : obscura.installed
          ? `${obscura.version ?? 'installed'}${sessionCached ? ', YouTube session cached' : ' (no session cached yet)'}`
          : 'not installed (optional stealth session)'
    }`,
    `PO token providers: ${potProviders.length > 0 ? potProviders.join(', ') : 'none'}`,
    `Impersonate targets: ${
      capabilities.impersonateTargets.length > 0
        ? `${String(capabilities.impersonateTargets.length)} available`
        : 'none (install curl_cffi into yt-dlp to enable --impersonate)'
    }`,
    store.exists
      ? `Store: ${String(store.videos)} videos, ${String(store.comments)} comments, integrity ${store.integrity}`
      : 'Store: empty (nothing harvested yet)',
  ];

  return toolResult(lines.join('\n'), {
    ok: report.ok && !storeFailsHealth(store),
    ytDlp: report.ytDlp,
    ffmpeg: report.ffmpeg,
    whisper: {
      installed: whisper.installed,
      ...(whisper.version === undefined ? {} : { version: whisper.version }),
      modelConfigured: whisper.modelPath !== undefined,
      modelFound: whisper.modelFound,
    },
    concurrency: {
      active,
      queued,
      limit,
      ceiling,
      cooldownMs: pacer.cooldownMs,
      circuitOpen: pacer.circuitOpen,
    },
    cookies: session.cookies,
    proxy: session.proxy,
    obscura: {
      configured: obscura.configured,
      installed: obscura.installed,
      ...(obscura.version === undefined ? {} : { version: obscura.version }),
      sessionCached,
    },
    session: {
      potProviders,
      jsRuntimes,
      impersonateTargets: capabilities.impersonateTargets,
      ...(capabilities.probeFailed === undefined ? {} : { probeFailed: capabilities.probeFailed }),
    },
    store: {
      enabled: store.enabled,
      exists: store.exists,
      ...(store.storeVersion === undefined ? {} : { storeVersion: store.storeVersion }),
      sizeBytes: store.sizeBytes,
      walBytes: store.walBytes,
      integrity: store.integrity,
      channels: store.channels,
      videos: store.videos,
      comments: store.comments,
      ...(store.error === undefined ? {} : { error: store.error }),
    },
  });
}
