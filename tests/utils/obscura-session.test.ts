import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let home: string;

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, tmpdir: actual.tmpdir };
});

vi.mock('execa', () => ({ execa: vi.fn() }));

vi.mock('../../src/utils/obscura-probe.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/obscura-probe.js')>();
  return { ...actual, probeObscura: vi.fn() };
});

vi.mock('../../src/utils/ytdlp-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/ytdlp-env.js')>();
  return { ...actual, cachedYtDlpEnv: vi.fn() };
});

import { execa } from 'execa';
import { cachedYtDlpEnv } from '../../src/utils/ytdlp-env.js';
import { probeObscura } from '../../src/utils/obscura-probe.js';
import {
  captureYouTubeCookies,
  hasObscuraSession,
  obscuraProxy,
  OBSCURA_SESSION_TTL_MS,
  refreshObscuraSession,
  sessionCookieArgs,
} from '../../src/utils/obscura-session.js';
import { obscuraCookieJarPath, writeObscuraCookieJar } from '../../src/utils/obscura-cookies.js';

interface SentMessage {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

type Responder = (
  message: SentMessage
) => { result?: unknown; error?: { message?: string } } | undefined;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static behavior: 'open' | 'error' | 'silent' = 'open';
  static responder: Responder = () => ({});
  static throwOnSend = false;

  readonly url: string;
  sent: SentMessage[] = [];
  closed = false;
  private listeners = new Map<string, { callback: (event: unknown) => void; once: boolean }[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (FakeWebSocket.behavior === 'open') this.emit('open', {});
      else if (FakeWebSocket.behavior === 'error') this.emit('error', {});
    });
  }

  addEventListener(
    type: string,
    callback: (event: unknown) => void,
    options?: { once?: boolean }
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ callback, once: options?.once === true });
    this.listeners.set(type, list);
  }

  send(data: string): void {
    if (FakeWebSocket.throwOnSend) throw new Error('socket send failed');
    const message = JSON.parse(data) as SentMessage;
    this.sent.push(message);
    const response = FakeWebSocket.responder(message);
    if (response !== undefined) {
      queueMicrotask(() => {
        this.emit('message', { data: JSON.stringify({ id: message.id, ...response }) });
      });
    }
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, event: unknown): void {
    const list = this.listeners.get(type) ?? [];
    for (const entry of [...list]) {
      if (entry.once) {
        const remaining = (this.listeners.get(type) ?? []).filter((item) => item !== entry);
        this.listeners.set(type, remaining);
      }
      entry.callback(event);
    }
  }
}

const fakeChild = (exit = true, killThrows = false): ReturnType<typeof Object.assign> => {
  const promise = exit ? Promise.resolve({}) : new Promise(() => undefined);
  const kill = vi.fn(() => {
    if (killThrows) throw new Error('already exited');
  });
  return Object.assign(promise, { kill });
};

const OK_RESPONDER: Responder = (message) => {
  switch (message.method) {
    case 'Target.createTarget':
      return { result: { targetId: 'target-1' } };
    case 'Target.attachToTarget':
      return { result: { sessionId: 'session-1' } };
    case 'Page.enable':
      return { result: {} };
    case 'Page.navigate':
      return { result: { frameId: 'frame-1' } };
    case 'Runtime.evaluate':
      return { result: { result: { value: 'complete' } } };
    case 'Storage.getCookies':
      return {
        result: {
          cookies: [
            {
              name: 'VISITOR_INFO1_LIVE',
              value: 'abc',
              domain: '.youtube.com',
              path: '/',
              secure: true,
              httpOnly: true,
              expires: 1_700_000_000,
            },
            { name: 'NID', value: 'nope', domain: '.google.com', path: '/' },
          ],
        },
      };
    default:
      return { result: {} };
  }
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yk-obscura-session-'));
  vi.clearAllMocks();
  process.env.YOUTUBE_MCP_OBSCURA = 'auto';
  delete process.env.YOUTUBE_MCP_PROXY;
  delete process.env.YOUTUBE_MCP_OBSCURA_PATH;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  FakeWebSocket.instances = [];
  FakeWebSocket.behavior = 'open';
  FakeWebSocket.responder = OK_RESPONDER;
  FakeWebSocket.throwOnSend = false;
  vi.mocked(cachedYtDlpEnv).mockReturnValue({ args: [], cookies: 'none', proxy: false });
  vi.mocked(probeObscura).mockResolvedValue({
    configured: 'auto',
    installed: true,
    binary: '/fake/obscura',
  });
  vi.mocked(execa).mockReturnValue(fakeChild() as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.YOUTUBE_MCP_OBSCURA;
  delete process.env.YOUTUBE_MCP_PROXY;
  delete process.env.YOUTUBE_MCP_OBSCURA_PATH;
  rmSync(home, { recursive: true, force: true });
});

describe('obscuraProxy', () => {
  it('passes through HTTP and SOCKS5 proxies and converts socks5h', () => {
    expect(obscuraProxy({})).toBeUndefined();
    expect(obscuraProxy({ YOUTUBE_MCP_PROXY: 'http://127.0.0.1:8080' })).toBe(
      'http://127.0.0.1:8080/'
    );
    expect(obscuraProxy({ YOUTUBE_MCP_PROXY: 'socks5h://127.0.0.1:1080' })).toBe(
      'socks5://127.0.0.1:1080'
    );
  });

  it('rejects malformed and unsupported proxies', () => {
    expect(() => obscuraProxy({ YOUTUBE_MCP_PROXY: 'nope' })).toThrow(/must be a URL/);
    expect(() => obscuraProxy({ YOUTUBE_MCP_PROXY: 'socks4://127.0.0.1:1080' })).toThrow(
      /only http, https and socks5/
    );
  });
});

describe('captureYouTubeCookies', () => {
  it('drives Obscura over CDP and returns its cookies', async () => {
    const cookies = await captureYouTubeCookies({
      binary: '/fake/obscura',
      proxy: 'http://127.0.0.1:8080',
      timeoutMs: 1_000,
    });

    expect(cookies).toHaveLength(2);
    const [command, args] = vi.mocked(execa).mock.calls[0] ?? [];
    expect(command).toBe('/fake/obscura');
    expect(args).toEqual(
      expect.arrayContaining(['serve', '--stealth', '--proxy', 'http://127.0.0.1:8080'])
    );
    expect(FakeWebSocket.instances[0]?.sent.map((message) => message.method)).toEqual([
      'Target.createTarget',
      'Target.attachToTarget',
      'Page.enable',
      'Page.navigate',
      'Runtime.evaluate',
      'Storage.getCookies',
    ]);
    expect(FakeWebSocket.instances[0]?.closed).toBe(true);
  });

  it('omits --proxy when none is configured', async () => {
    await captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 });
    const args = vi.mocked(execa).mock.calls[0]?.[1] as string[];
    expect(args).not.toContain('--proxy');
  });

  it('rejects a navigation error returned by CDP', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Page.navigate'
        ? { result: { errorText: 'net::ERR' } }
        : OK_RESPONDER(message);

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).rejects.toThrow('could not open YouTube');
  });

  it('rejects an unreadable cookie response', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Storage.getCookies'
        ? { result: { cookies: [{ name: 42 }] } }
        : OK_RESPONDER(message);

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).rejects.toThrow();
  });

  it('gives up when the page never reports complete', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Runtime.evaluate'
        ? { result: { result: { value: 'loading' } } }
        : OK_RESPONDER(message);

    await expect(captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1 })).rejects.toThrow(
      'did not finish loading'
    );
  });

  it('reports an error when the CDP socket never opens, and when it errors', async () => {
    FakeWebSocket.behavior = 'silent';
    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 20 })
    ).rejects.toThrow();

    FakeWebSocket.behavior = 'error';
    FakeWebSocket.instances = [];
    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1 })
    ).rejects.toThrow();
  });

  it('surfaces a CDP error response', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Target.createTarget'
        ? { error: { message: 'no target' } }
        : OK_RESPONDER(message);

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).rejects.toThrow('Obscura CDP error: no target');
  });
});

describe('sessionCookieArgs and hasObscuraSession', () => {
  it('returns no extra flags until a fresh jar exists', () => {
    expect(hasObscuraSession()).toBe(false);
    expect(sessionCookieArgs()).toEqual([]);
  });

  it('returns --cookies for a fresh jar and ignores an expired one', async () => {
    await writeObscuraCookieJar([{ name: 'SID', value: 'v', domain: '.youtube.com', path: '/' }]);
    expect(hasObscuraSession()).toBe(true);
    expect(sessionCookieArgs()).toEqual(['--cookies', obscuraCookieJarPath()]);

    const old = new Date(Date.now() - OBSCURA_SESSION_TTL_MS - 1_000);
    utimesSync(obscuraCookieJarPath(), old, old);
    expect(hasObscuraSession()).toBe(false);
    expect(sessionCookieArgs()).toEqual([]);
  });

  it('lets user cookies and the off switch win over the jar', async () => {
    await writeObscuraCookieJar([{ name: 'SID', value: 'v', domain: '.youtube.com', path: '/' }]);
    vi.mocked(cachedYtDlpEnv).mockReturnValue({ args: [], cookies: 'file', proxy: false });
    expect(sessionCookieArgs()).toEqual([]);

    vi.mocked(cachedYtDlpEnv).mockReturnValue({ args: [], cookies: 'none', proxy: false });
    process.env.YOUTUBE_MCP_OBSCURA = 'off';
    expect(sessionCookieArgs()).toEqual([]);
  });
});

describe('refreshObscuraSession', () => {
  it('writes a YouTube-only jar through a fresh Obscura session', async () => {
    const refreshed = await refreshObscuraSession();

    expect(refreshed).toBe(true);
    const jar = readFileSync(obscuraCookieJarPath(), 'utf-8');
    expect(jar).toContain('VISITOR_INFO1_LIVE');
    expect(jar).not.toContain('NID');
    expect(FakeWebSocket.instances[0]?.sent.length).toBeGreaterThan(0);
  });

  it('does nothing when disabled, when user cookies are configured, or when Obscura is absent', async () => {
    process.env.YOUTUBE_MCP_OBSCURA = 'off';
    expect(await refreshObscuraSession()).toBe(false);

    process.env.YOUTUBE_MCP_OBSCURA = 'auto';
    vi.mocked(cachedYtDlpEnv).mockReturnValue({ args: [], cookies: 'browser', proxy: false });
    expect(await refreshObscuraSession()).toBe(false);

    vi.mocked(cachedYtDlpEnv).mockReturnValue({ args: [], cookies: 'none', proxy: false });
    vi.mocked(probeObscura).mockResolvedValue({ configured: 'auto', installed: false });
    expect(await refreshObscuraSession()).toBe(false);
  });

  it('returns false rather than throwing when the session yields no usable cookies', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Storage.getCookies'
        ? { result: { cookies: [{ name: 'NID', value: 'x', domain: '.google.com', path: '/' }] } }
        : OK_RESPONDER(message);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await refreshObscuraSession()).toBe(false);
    error.mockRestore();
  });

  it('logs a warning without cookie details when capture fails', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Target.createTarget'
        ? { error: { message: 'boom' } }
        : OK_RESPONDER(message);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await refreshObscuraSession()).toBe(false);
    log.mockRestore();
  });

  it('ignores malformed, unrelated and non-string CDP messages while answering the request', async () => {
    FakeWebSocket.responder = (message) => {
      if (message.method === 'Target.createTarget') {
        const socket = FakeWebSocket.instances[0];
        socket?.emit('message', { data: 'not json' });
        socket?.emit('message', { data: JSON.stringify({ result: {} }) });
        socket?.emit('message', { data: JSON.stringify({ id: 999, result: {} }) });
        socket?.emit('message', {
          data: Buffer.from(JSON.stringify({ id: 9998, result: {} })),
        });
        socket?.emit('message', {
          data: new TextEncoder().encode(JSON.stringify({ id: 9997, result: {} })).buffer,
        });
        socket?.emit('message', { data: 42 });
      }
      return OK_RESPONDER(message);
    };

    const cookies = await captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 });
    expect(cookies).toHaveLength(2);
  });

  it('reports an error response without a message as an unknown CDP error', async () => {
    FakeWebSocket.responder = (message) =>
      message.method === 'Target.createTarget' ? { error: {} } : OK_RESPONDER(message);

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).rejects.toThrow('Obscura CDP error: unknown error');
  });

  it('surfaces a CDP send failure', async () => {
    FakeWebSocket.throwOnSend = true;

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).rejects.toThrow('could not send');
  });

  it('rejects the pending command when the CDP socket closes', async () => {
    FakeWebSocket.responder = (message) => {
      if (message.method === 'Target.createTarget') {
        const socket = FakeWebSocket.instances[0];
        queueMicrotask(() => socket?.emit('close', {}));
        return undefined;
      }
      return OK_RESPONDER(message);
    };

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).rejects.toThrow('connection closed');
  });

  it('tolerates an already-exited child and still sends SIGKILL after the grace period', async () => {
    const child = fakeChild(false, true);
    vi.mocked(execa).mockReturnValue(child as never);

    await expect(
      captureYouTubeCookies({ binary: '/fake/obscura', timeoutMs: 1_000 })
    ).resolves.toHaveLength(2);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('returns false when the installed status has no binary path', async () => {
    vi.mocked(probeObscura).mockResolvedValue({ configured: 'auto', installed: true });
    expect(await refreshObscuraSession()).toBe(false);
  });
});
