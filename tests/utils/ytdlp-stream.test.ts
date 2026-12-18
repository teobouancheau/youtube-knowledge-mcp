import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';

const { FakeExecaError } = vi.hoisted(() => ({
  FakeExecaError: class FakeExecaError extends Error {
    isCanceled = false;
    timedOut = false;
    stderr = '';
    shortMessage = 'Command failed';
  },
}));

vi.mock('execa', () => ({ execa: vi.fn(), ExecaError: FakeExecaError }));

vi.mock('../../src/utils/obscura-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/obscura-session.js')>();
  return {
    ...actual,
    refreshObscuraSession: vi.fn(() => Promise.resolve(false)),
    sessionCookieArgs: vi.fn(() => []),
  };
});

import { execa } from 'execa';
import { refreshObscuraSession } from '../../src/utils/obscura-session.js';
import { resetPacer } from '../../src/utils/ytdlp-pacer.js';
import { runYtDlpLines } from '../../src/utils/ytdlp-stream.js';
import { concurrencyState } from '../../src/utils/ytdlp.js';

const mockedExeca = vi.mocked(execa);

/** A child whose stdout yields `lines`, then settles as `outcome` says. */
function child(lines: string[], outcome: 'ok' | 'fail' = 'ok', errors: string[] = []): unknown {
  const stdout = Readable.from(lines.map((line) => `${line}\n`));
  const stderr = Readable.from(errors.map((line) => `${line}\n`));
  const settled =
    outcome === 'ok' ? Promise.resolve({ stdout: '' }) : Promise.reject(new Error('walk died'));
  return Object.assign(settled, { stdout, stderr });
}

function failWith(stderr: string): ReturnType<typeof Object.assign> {
  const error = Object.assign(new FakeExecaError('failed'), {
    stderr,
    shortMessage: 'Command failed',
    isCanceled: false,
    timedOut: false,
  });
  const settled = Promise.reject(error);
  return Object.assign(settled, { stdout: Readable.from([]), stderr: Readable.from([]) });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPacer();
  vi.mocked(refreshObscuraSession).mockResolvedValue(false);
});

describe('runYtDlpLines', () => {
  it('hands over each line as it arrives', async () => {
    mockedExeca.mockReturnValue(child(['a', 'b', 'c']) as never);
    const seen: string[] = [];

    const result = await runYtDlpLines(['--flat-playlist'], {
      target: 'https://youtube.com/@x',
      onLine: (line) => seen.push(line),
    });

    expect(seen).toEqual(['a', 'b', 'c']);
    expect(result).toEqual({ lines: 3, completed: true });
  });

  it('keeps what it delivered when the walk dies part-way', async () => {
    // The reason streaming exists: a 40,000-entry listing killed at minute
    // nine used to yield nothing at all.
    mockedExeca.mockReturnValue(child(['a', 'b'], 'fail') as never);
    const seen: string[] = [];

    const result = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: (line) => seen.push(line),
    });

    expect(seen).toEqual(['a', 'b']);
    expect(result).toMatchObject({ lines: 2, completed: false });
    expect(result.error?.code).toBe('YTDLP_FAILED');
  });

  it('classifies a failed walk from its stderr stream', async () => {
    mockedExeca.mockReturnValue(
      child([], 'fail', ['ERROR: This channel does not have a releases tab']) as never
    );

    const result = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });

    expect(result.completed).toBe(false);
    expect(result.error?.code).toBe('NOT_FOUND');
  });

  it('skips blank lines rather than counting them as entries', async () => {
    mockedExeca.mockReturnValue(child(['a', '', '   ', 'b']) as never);

    const result = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });

    expect(result.lines).toBe(2);
  });

  it('puts session flags first and the target behind the terminator', async () => {
    mockedExeca.mockReturnValue(child(['a']) as never);

    await runYtDlpLines(['--flat-playlist'], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });

    const argv = mockedExeca.mock.calls[0]?.[1] as string[];
    expect(argv.at(-2)).toBe('--');
    expect(argv.at(-1)).toBe('https://youtube.com/@x');
    expect(argv.indexOf('--socket-timeout')).toBe(0);
  });

  it('refuses to start on an already-cancelled request', async () => {
    const { runWithRequestContext } = await import('../../src/utils/context.js');
    const controller = new AbortController();
    controller.abort();
    mockedExeca.mockReturnValue(child(['a']) as never);

    await expect(
      runWithRequestContext({ signal: controller.signal }, () =>
        runYtDlpLines([], { target: 'https://youtube.com/@x', onLine: () => undefined })
      )
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(mockedExeca).not.toHaveBeenCalled();
  });

  it('releases its concurrency slot even when the walk fails', async () => {
    mockedExeca.mockReturnValue(child(['a'], 'fail') as never);

    await runYtDlpLines([], { target: 'https://youtube.com/@x', onLine: () => undefined });

    expect(concurrencyState().active).toBe(0);
  });

  it('retries a transient failure before the first line is delivered', async () => {
    let calls = 0;
    mockedExeca.mockImplementation(() => {
      calls++;
      return calls === 1
        ? (failWith('HTTP Error 429: Too Many Requests') as never)
        : (child(['a']) as never);
    });

    const result = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });

    expect(result).toEqual({ lines: 1, completed: true });
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('does not retry when the walk asked for none or after a partial line', async () => {
    mockedExeca.mockReturnValue(failWith('HTTP Error 429: Too Many Requests') as never);
    const noRetry = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      retry: false,
      onLine: () => undefined,
    });
    expect(noRetry).toMatchObject({ completed: false });
    expect(mockedExeca).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    resetPacer();
    mockedExeca.mockReturnValue(child(['a'], 'fail') as never);
    const partial = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });
    expect(partial.completed).toBe(false);
    expect(mockedExeca).toHaveBeenCalledTimes(1);
  });

  it('refreshes through Obscura once on a bot check and retries', async () => {
    vi.mocked(refreshObscuraSession).mockResolvedValue(true);
    let calls = 0;
    mockedExeca.mockImplementation(() => {
      calls++;
      return calls === 1
        ? (failWith('Sign in to confirm you’re not a bot') as never)
        : (child(['a']) as never);
    });

    const result = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });

    expect(result).toEqual({ lines: 1, completed: true });
    expect(refreshObscuraSession).toHaveBeenCalledTimes(1);
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('gives up on a bot check when no refresh is available', async () => {
    mockedExeca.mockReturnValue(failWith('Sign in to confirm you’re not a bot') as never);

    const result = await runYtDlpLines([], {
      target: 'https://youtube.com/@x',
      onLine: () => undefined,
    });

    expect(result).toMatchObject({ completed: false });
    expect(result.error?.code).toBe('BOT_CHECK');
    expect(refreshObscuraSession).toHaveBeenCalledTimes(1);
  });
});
