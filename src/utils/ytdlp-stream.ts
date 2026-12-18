import { execa } from 'execa';
import { createInterface } from 'node:readline';
import { currentContext } from './context.js';
import { sleep } from './sleep.js';
import { acquireSlot, releaseSlot } from './ytdlp-limiter.js';
import { onFailure, onSuccess, policyFor } from './ytdlp-pacer.js';
import { YouTubeError, classifyYtDlpFailure } from './errors.js';
import { buildYtDlpArgv, translateExecaFailure, waitBeforeAttempt } from './ytdlp.js';
import { refreshObscuraSession } from './obscura-session.js';

/**
 * Running yt-dlp and reading its output a line at a time.
 *
 * `runYtDlp` buffers everything into a string, which is right for a metadata
 * read and wrong for a long walk: a 40,000-entry channel listing killed at
 * minute nine yields nothing at all, and the 64MB buffer is a hard ceiling.
 *
 * Here each line is handed over as it arrives, so a caller can checkpoint as
 * it goes and keep what it already had. Paired with `--lazy-playlist`, which
 * makes yt-dlp emit entries while it walks rather than after.
 */

export interface StreamOptions {
  label?: string;
  timeoutMs?: number;
  target: string;
  /** Called per line, in order. A throw here aborts the walk. */
  onLine: (line: string) => void;
  /** Retry transient failures before any line was delivered. */
  retry?: boolean;
}

const MAX_STDERR_CHARS = 64_000;

export interface StreamResult {
  lines: number;
  /** False when the walk was cut short, so the caller knows not to claim completeness. */
  completed: boolean;
  /** The typed cause when the walk was cut short. */
  error?: YouTubeError;
}

/**
 * Streams stdout line by line.
 *
 * A failure part-way through is not thrown away: the caller keeps every line
 * delivered so far and is told the walk did not complete, which is the whole
 * point of streaming rather than buffering. It shares the limiter, pacer and
 * cancellation semantics of `runYtDlp`; once a line is out it cannot be replayed
 * without duplicating entries, so only failures before the first line retry.
 */
export async function runYtDlpLines(args: string[], options: StreamOptions): Promise<StreamResult> {
  const { timeoutMs = 0, target, onLine, retry = true, label = 'yt-dlp' } = options;
  const { signal } = currentContext();
  let lines = 0;
  let struck = false;
  let refreshedSession = false;

  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted === true) {
      throw new YouTubeError('CANCELLED', 'The request was cancelled.');
    }

    await waitBeforeAttempt(attempt, label, signal);
    const linesBefore = lines;
    let retryDelayMs: number | undefined;
    let stderr = '';

    await acquireSlot(signal);
    try {
      const child = execa('yt-dlp', buildYtDlpArgv(args, target), {
        timeout: timeoutMs > 0 ? timeoutMs : undefined,
        cancelSignal: signal,
        buffer: false,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      // With `buffer: false` the stderr text is not on the rejected error, so
      // keep a bounded copy to classify the failure the way buffered runs do.
      child.stderr.on('data', (chunk: unknown) => {
        if (stderr.length < MAX_STDERR_CHARS) {
          stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        }
      });

      // `stdout: 'pipe'` with `buffer: false` guarantees a stream here, so there
      // is nothing to guard against.
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of reader) {
        if (line.trim() === '') continue;
        onLine(line);
        lines += 1;
      }

      await child;
      onSuccess();
      return { lines, completed: true };
    } catch (error) {
      let failure = translateExecaFailure(error, timeoutMs);
      if (failure.code === 'YTDLP_FAILED' && stderr !== '') {
        failure = classifyYtDlpFailure(stderr, error);
      }
      if (failure.code === 'BOT_CHECK' && retry && !refreshedSession && lines === linesBefore) {
        const refreshed = await refreshObscuraSession();
        if (refreshed) {
          refreshedSession = true;
          continue;
        }
      }
      const decision = onFailure(failure.code, attempt, Date.now(), { strike: !struck });
      if (policyFor(failure.code).cooldown !== 'none') struck = true;
      if (failure.code === 'CANCELLED') throw failure;

      if (retry && failure.retryable && !decision.giveUp && lines === linesBefore) {
        retryDelayMs = decision.delayMs;
      } else {
        return { lines, completed: false, error: failure };
      }
    } finally {
      releaseSlot();
    }

    await sleep(retryDelayMs, signal);
  }
}
