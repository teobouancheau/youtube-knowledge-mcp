import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  filterYouTubeCookies,
  isYouTubeCookieDomain,
  obscuraCookieJarPath,
  toNetscapeCookieJar,
  writeObscuraCookieJar,
  type BrowserCookie,
} from '../../src/utils/obscura-cookies.js';

let home: string;

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, tmpdir: actual.tmpdir };
});

const cookie = (overrides: Partial<BrowserCookie> = {}): BrowserCookie => ({
  name: 'VISITOR_INFO1_LIVE',
  value: 'abc123',
  domain: '.youtube.com',
  path: '/',
  ...overrides,
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yk-obscura-cookies-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('YouTube cookie domains', () => {
  it.each(['.youtube.com', 'youtube.com', 'www.youtube.com', '.www.youtube.com'])(
    'accepts %s',
    (domain) => {
      expect(isYouTubeCookieDomain(domain)).toBe(true);
    }
  );

  it.each(['.google.com', 'notyoutube.com', 'youtube.com.evil.example', 'evil.example'])(
    'rejects %s',
    (domain) => {
      expect(isYouTubeCookieDomain(domain)).toBe(false);
    }
  );
});

describe('filterYouTubeCookies', () => {
  it('keeps only safe cookies scoped to YouTube', () => {
    const kept = filterYouTubeCookies([
      cookie(),
      cookie({ name: 'SID', domain: '.google.com' }),
      cookie({ name: '', value: 'x' }),
      cookie({ value: 'bad\nvalue' }),
      cookie({ domain: '.youtube.com\n' }),
      cookie({ path: '' }),
    ]);

    expect(kept).toHaveLength(1);
    expect(kept[0]?.name).toBe('VISITOR_INFO1_LIVE');
  });
});

describe('toNetscapeCookieJar', () => {
  it('writes the Netscape fields, sorted and tab-delimited', () => {
    const jar = toNetscapeCookieJar([
      cookie({
        name: 'SECOND',
        value: 'two',
        secure: true,
        httpOnly: true,
        expires: 1_700_000_000.9,
      }),
      cookie({ name: 'FIRST', value: 'one', domain: 'www.youtube.com', expires: -1 }),
    ]);

    const lines = jar.split('\n');
    expect(lines[0]).toBe('# Netscape HTTP Cookie File');
    expect(lines[2]).toBe('#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1700000000\tSECOND\ttwo');
    expect(lines[3]).toBe('www.youtube.com\tFALSE\t/\tFALSE\t0\tFIRST\tone');
  });

  it('uses a zero expiry when no finite positive expiry was given', () => {
    const jar = toNetscapeCookieJar([cookie({ expires: Number.NaN })]);
    expect(jar).toContain('\t0\tVISITOR_INFO1_LIVE\tabc123');
  });
});

describe('writeObscuraCookieJar', () => {
  it('writes a private jar and returns its path', async () => {
    const path = await writeObscuraCookieJar([cookie()]);

    expect(path).toBe(obscuraCookieJarPath());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf-8')).toContain('\tVISITOR_INFO1_LIVE\tabc123');
  });

  it('refuses to write a jar with no usable YouTube cookie', async () => {
    await expect(writeObscuraCookieJar([cookie({ domain: 'google.com' })])).rejects.toThrow(
      'no usable YouTube cookies'
    );
    expect(existsSync(obscuraCookieJarPath())).toBe(false);
  });
});
