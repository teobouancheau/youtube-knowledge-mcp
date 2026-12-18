import { dirname } from 'node:path';
import { dataDir, ensurePrivateDir } from './paths.js';
import { PRIVATE_FILE_MODE, writeFileAtomic } from './json-file.js';

/**
 * Turning Obscura's browser cookies into a yt-dlp cookie jar.
 *
 * Only cookies scoped to YouTube are kept: the browser session also touches
 * Google accounts and consent hosts, and none of that belongs in a jar handed
 * to yt-dlp. Values with control characters are dropped rather than written
 * into a tab-delimited file. The jar is written atomically with owner-only
 * permissions and never logged.
 */

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
}

export function isYouTubeCookieDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase().replace(/^\./, '');
  return normalized === 'youtube.com' || normalized.endsWith('.youtube.com');
}

function isSafeField(value: string): boolean {
  if (value.length === 0) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function filterYouTubeCookies(cookies: readonly BrowserCookie[]): BrowserCookie[] {
  return cookies.filter(
    (cookie) =>
      isYouTubeCookieDomain(cookie.domain) &&
      isSafeField(cookie.name) &&
      isSafeField(cookie.value) &&
      isSafeField(cookie.domain) &&
      isSafeField(cookie.path)
  );
}

export function toNetscapeCookieJar(cookies: readonly BrowserCookie[]): string {
  const lines = [
    '# Netscape HTTP Cookie File',
    '# Generated from the local Obscura session. Do not edit by hand.',
  ];

  for (const cookie of [...cookies].sort(
    (a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name)
  )) {
    const domain = `${cookie.httpOnly === true ? '#HttpOnly_' : ''}${cookie.domain}`;
    const subdomains = cookie.domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const expires =
      cookie.expires !== undefined && Number.isFinite(cookie.expires) && cookie.expires > 0
        ? String(Math.floor(cookie.expires))
        : '0';
    lines.push(
      [
        domain,
        subdomains,
        cookie.path,
        cookie.secure === true ? 'TRUE' : 'FALSE',
        expires,
        cookie.name,
        cookie.value,
      ].join('\t')
    );
  }

  return `${lines.join('\n')}\n`;
}

export function obscuraCookieJarPath(): string {
  return dataDir('session', 'obscura-cookies.txt');
}

export async function writeObscuraCookieJar(cookies: readonly BrowserCookie[]): Promise<string> {
  const filtered = filterYouTubeCookies(cookies);
  if (filtered.length === 0) {
    throw new Error('Obscura returned no usable YouTube cookies.');
  }

  const path = obscuraCookieJarPath();
  await ensurePrivateDir(dirname(path));
  await writeFileAtomic(path, toNetscapeCookieJar(filtered), { mode: PRIVATE_FILE_MODE });
  return path;
}
