import { createServer } from 'node:net';
import { statSync } from 'node:fs';
import { z } from 'zod';
import { execa } from 'execa';
import { log } from './context.js';
import { envString } from './env.js';
import { sleep } from './sleep.js';
import { cachedYtDlpEnv } from './ytdlp-env.js';
import { singleFlight } from './single-flight.js';
import {
  filterYouTubeCookies,
  obscuraCookieJarPath,
  writeObscuraCookieJar,
  type BrowserCookie,
} from './obscura-cookies.js';
import { probeObscura, readObscuraConfig } from './obscura-probe.js';

/**
 * Borrowing a YouTube session from Obscura for yt-dlp.
 *
 * Obscura is a headless browser with a stealth transport: it can load
 * youtube.com like a browser and hand back the cookies that session received.
 * yt-dlp still does every extraction and download; it just gets a fresher,
 * more browser-like session when YouTube refuses the default one.
 */

export const OBSCURA_SESSION_TTL_MS = 6 * 60 * 60_000;
const STARTUP_TIMEOUT_MS = 15_000;
const POLL_MS = 150;
const CONNECT_TIMEOUT_MS = 500;
const CDP_CALL_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 1_500;
const YOUTUBE_HOME = 'https://www.youtube.com/';

const cookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  expires: z.number().optional(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
});
const cookiesResponseSchema = z.object({ cookies: z.array(cookieSchema) });
const targetSchema = z.object({ targetId: z.string() });
const attachSchema = z.object({ sessionId: z.string() });
const navigateSchema = z.looseObject({ errorText: z.string().optional() });
const evaluateSchema = z.looseObject({
  result: z.looseObject({ value: z.unknown() }).optional(),
});

/** Exit codes or errors from one CDP command, shaped like JSON-RPC. */
interface CdpMessage {
  id?: unknown;
  result?: unknown;
  error?: { message?: unknown };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      this.handleMessage(event.data);
    });
    socket.addEventListener('close', () => {
      this.failAll(new Error('Obscura CDP connection closed.'));
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Obscura CDP ${method} timed out.`));
      }, CDP_CALL_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });

      try {
        this.socket.send(
          JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })
        );
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Obscura CDP could not send ${method}.`));
      }
    });
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }

  private handleMessage(data: unknown): void {
    let message: CdpMessage;
    try {
      message = parseMessage(data);
    } catch {
      return;
    }

    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);

    if (message.error !== undefined) {
      const detail =
        typeof message.error.message === 'string' ? message.error.message : 'unknown error';
      pending.reject(new Error(`Obscura CDP error: ${detail}`));
      return;
    }
    pending.resolve(message.result ?? {});
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function parseMessage(data: unknown): CdpMessage {
  if (typeof data === 'string') return JSON.parse(data) as CdpMessage;
  if (data instanceof ArrayBuffer) {
    return JSON.parse(Buffer.from(data).toString('utf8')) as CdpMessage;
  }
  if (ArrayBuffer.isView(data)) {
    return JSON.parse(
      Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
    ) as CdpMessage;
  }
  return JSON.parse(String(data)) as CdpMessage;
}

function connectCdp(endpoint: string, timeoutMs: number): Promise<CdpConnection> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    const timer = setTimeout(() => {
      reject(new Error('Obscura CDP did not accept a connection.'));
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }, timeoutMs);
    timer.unref();

    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve(new CdpConnection(socket));
      },
      { once: true }
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('Obscura CDP connection failed.'));
      },
      { once: true }
    );
  });
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolve(port);
      });
    });
  });
}

/** Translate YOUTUBE_MCP_PROXY to the protocols Obscura accepts. */
export function obscuraProxy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = envString('YOUTUBE_MCP_PROXY', env);
  if (raw === undefined) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('YOUTUBE_MCP_PROXY must be a URL.');
  }
  if (url.protocol === 'socks5h:') url.protocol = 'socks5:';
  if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'socks5:') {
    return url.toString();
  }
  throw new Error('Obscura supports only http, https and socks5 proxies.');
}

async function waitForReady(
  cdp: CdpConnection,
  sessionId: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const raw = await cdp.send(
      'Runtime.evaluate',
      { expression: 'document.readyState', returnByValue: true },
      sessionId
    );
    const parsed = evaluateSchema.safeParse(raw);
    if (parsed.success && parsed.data.result?.value === 'complete') return;
    if (Date.now() >= deadline) throw new Error('Obscura did not finish loading YouTube.');
    await sleep(POLL_MS);
  }
}

async function stopObscura(
  child: { kill: (signal?: NodeJS.Signals) => unknown },
  exited: Promise<void>
): Promise<void> {
  try {
    child.kill('SIGTERM');
  } catch {
    // Already exited.
  }
  await Promise.race([
    exited,
    sleep(STOP_GRACE_MS).then(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
    }),
  ]);
}

export async function captureYouTubeCookies(options: {
  binary: string;
  proxy?: string | undefined;
  timeoutMs?: number;
}): Promise<BrowserCookie[]> {
  const timeoutMs = options.timeoutMs ?? STARTUP_TIMEOUT_MS;
  const port = await findFreePort();
  const args = [
    'serve',
    '--port',
    String(port),
    '--stealth',
    ...(options.proxy === undefined ? [] : ['--proxy', options.proxy]),
  ];
  const child = execa(options.binary, args, { reject: false });
  const exited = child.then(
    () => undefined,
    () => undefined
  );

  let cdp: CdpConnection | undefined;
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const attemptTimeout = Math.max(1, Math.min(CONNECT_TIMEOUT_MS, deadline - Date.now()));
        cdp = await connectCdp(`ws://127.0.0.1:${String(port)}/devtools/browser`, attemptTimeout);
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await sleep(POLL_MS);
      }
    }

    const target = targetSchema.parse(
      await cdp.send('Target.createTarget', { url: 'about:blank' })
    );
    const attached = attachSchema.parse(
      await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    );
    await cdp.send('Page.enable', {}, attached.sessionId);
    const navigation = navigateSchema.parse(
      await cdp.send('Page.navigate', { url: YOUTUBE_HOME }, attached.sessionId)
    );
    if (navigation.errorText !== undefined && navigation.errorText !== '') {
      throw new Error('Obscura could not open YouTube.');
    }

    await waitForReady(cdp, attached.sessionId, timeoutMs);
    const cookies = cookiesResponseSchema.parse(await cdp.send('Storage.getCookies', {}));
    return cookies.cookies;
  } finally {
    cdp?.close();
    await stopObscura(child, exited);
  }
}

/** True when an Obscura cookie jar exists and is still inside its TTL. */
export function hasObscuraSession(now = Date.now()): boolean {
  try {
    const info = statSync(obscuraCookieJarPath());
    return info.isFile() && now - info.mtimeMs < OBSCURA_SESSION_TTL_MS;
  } catch {
    return false;
  }
}

/**
 * Extra yt-dlp flags for the cached Obscura jar.
 *
 * Explicit user cookies always win; the jar is used only when the operator has
 * not configured their own session and it is fresh.
 */
export function sessionCookieArgs(now = Date.now()): string[] {
  if (readObscuraConfig().mode === 'off') return [];
  if (cachedYtDlpEnv().cookies !== 'none') return [];
  return hasObscuraSession(now) ? ['--cookies', obscuraCookieJarPath()] : [];
}

const refreshFlight = singleFlight<string, boolean>(async () => {
  const config = readObscuraConfig();
  if (config.mode === 'off' || cachedYtDlpEnv().cookies !== 'none') return false;

  const status = await probeObscura();
  if (!status.installed || status.binary === undefined) return false;

  try {
    const proxy = obscuraProxy();
    const cookies = await captureYouTubeCookies({
      binary: status.binary,
      ...(proxy === undefined ? {} : { proxy }),
    });
    const usable = filterYouTubeCookies(cookies);
    if (usable.length === 0) return false;
    await writeObscuraCookieJar(usable);
    return true;
  } catch {
    log('warning', 'Obscura session refresh failed. Check that `obscura serve --stealth` works.');
    return false;
  }
});

/** Warm a fresh YouTube cookie jar through Obscura; one refresh at a time. */
export function refreshObscuraSession(): Promise<boolean> {
  return refreshFlight.run('session');
}
