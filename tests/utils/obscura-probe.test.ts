import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('execa', () => ({ execa: vi.fn() }));

import { execa } from 'execa';
import {
  locateObscura,
  probeObscura,
  readObscuraConfig,
  resetObscuraProbeCache,
} from '../../src/utils/obscura-probe.js';

const mockedExeca = vi.mocked(execa);
let dir: string;
let originalPath: string | undefined;

function executable(name = 'obscura'): string {
  const path = join(dir, name);
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yk-obscura-probe-'));
  originalPath = process.env.PATH;
  process.env.PATH = dir;
  resetObscuraProbeCache();
  vi.clearAllMocks();
});

afterEach(() => {
  process.env.PATH = originalPath;
  delete process.env.YOUTUBE_MCP_OBSCURA_PATH;
  rmSync(dir, { recursive: true, force: true });
});

describe('readObscuraConfig', () => {
  it('defaults to auto and reads the optional binary path', () => {
    expect(readObscuraConfig({})).toEqual({ mode: 'auto' });
    expect(readObscuraConfig({ YOUTUBE_MCP_OBSCURA_PATH: '/opt/obscura' })).toEqual({
      mode: 'auto',
      path: '/opt/obscura',
    });
  });

  it('accepts off and rejects an unknown mode', () => {
    expect(readObscuraConfig({ YOUTUBE_MCP_OBSCURA: 'off' })).toEqual({ mode: 'off' });
    expect(() => readObscuraConfig({ YOUTUBE_MCP_OBSCURA: 'maybe' })).toThrow(
      /YOUTUBE_MCP_OBSCURA/
    );
  });
});

describe('locateObscura', () => {
  it('returns nothing when disabled or when the explicit path is not executable', () => {
    expect(locateObscura({ mode: 'off' })).toBeUndefined();
    expect(locateObscura({ mode: 'auto', path: join(dir, 'missing') })).toBeUndefined();
  });

  it('uses an explicit executable path', () => {
    const binary = executable();
    expect(locateObscura({ mode: 'auto', path: binary })).toBe(binary);
  });

  it('finds obscura on PATH and skips empty entries', () => {
    const binary = executable();
    process.env.PATH = `:${dir}`;
    expect(locateObscura({ mode: 'auto' })).toBe(binary);
  });

  it('returns undefined when PATH has no obscura', () => {
    process.env.PATH = dir;
    expect(locateObscura({ mode: 'auto' })).toBeUndefined();
  });
});

describe('probeObscura', () => {
  it('reports a version from obscura --version', async () => {
    const binary = executable();
    mockedExeca.mockResolvedValue({
      failed: false,
      stdout: 'obscura 0.2.9\n',
      stderr: '',
    } as never);

    const status = await probeObscura();

    expect(status).toMatchObject({
      configured: 'auto',
      installed: true,
      version: 'obscura 0.2.9',
      binary,
    });
    expect(mockedExeca).toHaveBeenCalledWith(binary, ['--version'], {
      timeout: 10_000,
      reject: false,
    });
  });

  it('caches a successful probe until forced', async () => {
    executable();
    mockedExeca.mockResolvedValue({ failed: false, stdout: 'obscura 1', stderr: '' } as never);

    await probeObscura();
    await probeObscura();
    expect(mockedExeca).toHaveBeenCalledTimes(1);

    await probeObscura({ force: true });
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('reports not installed without spawning when nothing was found', async () => {
    process.env.PATH = dir;

    const status = await probeObscura();

    expect(status).toEqual({
      configured: 'auto',
      installed: false,
      probeFailed: 'Obscura was not found on PATH.',
    });
    expect(mockedExeca).not.toHaveBeenCalled();
  });

  it('does not attach a failure reason when explicitly disabled', async () => {
    process.env.YOUTUBE_MCP_OBSCURA = 'off';
    process.env.PATH = '';
    try {
      expect(await probeObscura()).toEqual({ configured: 'off', installed: false });
    } finally {
      delete process.env.YOUTUBE_MCP_OBSCURA;
    }
  });

  it('reports a failing version command and caches the failure', async () => {
    const binary = executable();
    mockedExeca.mockResolvedValue({ failed: true, stdout: '', stderr: '' } as never);

    const first = await probeObscura();
    const second = await probeObscura();

    expect(first).toMatchObject({
      installed: false,
      binary,
      probeFailed: 'Obscura could not report its version.',
    });
    expect(second).toBe(first);
    expect(mockedExeca).toHaveBeenCalledTimes(1);
  });

  it('reports not installed when the spawn throws', async () => {
    executable();
    mockedExeca.mockRejectedValue(new Error('boom'));

    expect(await probeObscura()).toMatchObject({
      installed: false,
      probeFailed: 'Obscura could not report its version.',
    });
  });

  it('rejects an empty version output', async () => {
    executable();
    mockedExeca.mockResolvedValue({ failed: false, stdout: '\n', stderr: '' } as never);

    expect(await probeObscura()).toMatchObject({ installed: false });
  });
});
