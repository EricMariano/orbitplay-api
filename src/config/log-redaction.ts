/**
 * What the request log must never contain. Every request line carries the
 * URL, and the public play route (`/builds/:id/play/:token/*path`) puts its
 * only credential — the play token — in the path, once per file of the game.
 */
const PLAY_TOKEN_SEGMENT = /(\/builds\/[^/?#]+\/play\/)[^/?#]+/;

/** The URL with the play token replaced by `[REDACTED]`; any other URL as is. */
export function redactPlayToken(url: string): string {
  return url.replace(PLAY_TOKEN_SEGMENT, '$1[REDACTED]');
}

/**
 * pino-http `req` serializer. A play request keeps its redacted URL and loses
 * its route params, which repeat the token; every other request is untouched.
 */
export function serializeRequest<T extends { url?: unknown; params?: unknown }>(req: T): T {
  if (typeof req.url !== 'string' || !PLAY_TOKEN_SEGMENT.test(req.url)) return req;
  const out: Partial<T> = { ...req, url: redactPlayToken(req.url) };
  delete out.params;
  return out as T;
}

/**
 * Credential headers. The response's Set-Cookie carries the raw refresh token
 * (login, signup, refresh) — as sensitive as the request's Cookie header.
 */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];
