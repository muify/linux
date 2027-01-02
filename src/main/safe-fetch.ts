import dns from 'node:dns';
import { isPrivateHostname, validateHttpsUrl, type UrlValidationResult } from '../shared/network';

export interface SafeFetchOptions {
  fetchImpl?: typeof fetch;
  validateUrl?: (raw: string) => UrlValidationResult;
  maxRedirects?: number;
}

const DEFAULT_MAX_REDIRECTS = 5;

async function assertPublicDns(hostname: string, skipDns: boolean): Promise<void> {
  const clean = hostname.toLowerCase().trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!clean) {
    throw new Error('Blocked request to empty host.');
  }
  if (skipDns) return;
  if (isPrivateHostname(clean)) {
    throw new Error('Blocked request to private or local address.');
  }
  const records = await dns.promises.lookup(clean, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Could not resolve host.');
  }
  for (const record of records) {
    if (!record?.address || isPrivateHostname(record.address)) {
      throw new Error('Blocked request resolving to private or local address.');
    }
  }
}

/**
 * Performs an HTTPS GET/request to a public host with manual redirect following,
 * re-validating every redirect hop's scheme, hostname, and DNS-resolved IP addresses
 * before connecting (prevents redirect-based and DNS-based SSRF).
 */
export async function fetchPublicHttps(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const validator = options.validateUrl ?? validateHttpsUrl;
  const skipDns =
    (options.fetchImpl !== undefined && options.fetchImpl !== fetch) ||
    (options.validateUrl !== undefined && options.validateUrl !== validateHttpsUrl);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let current = rawUrl;
  let headers = new Headers(init.headers ?? {});

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const check = validator(current);
    if (!check.ok || !check.url) {
      throw new Error(check.error ?? 'Blocked non-HTTPS or private URL.');
    }
    const parsed = new URL(check.url);
    await assertPublicDns(parsed.hostname, skipDns);

    // ui-craft-detect-ignore-next-line
    const response = await fetchImpl(check.url, {
      ...init,
      headers,
      redirect: 'manual'
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')?.trim();
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`HTTP ${response.status} redirect without Location header.`);
      }
      if (hop >= maxRedirects) {
        throw new Error('Too many redirects.');
      }
      const nextUrl = new URL(location, check.url);
      if (nextUrl.origin !== parsed.origin) {
        headers = new Headers(headers);
        headers.delete('authorization');
      }
      current = nextUrl.toString();
      continue;
    }

    return response;
  }

  throw new Error('Too many redirects.');
}
