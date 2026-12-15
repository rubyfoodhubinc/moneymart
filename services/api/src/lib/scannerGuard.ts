import type { NextFunction, Request, Response } from 'express';

/**
 * Scanner guard.
 *
 * Bots sweep every public host for leaked files: /.env, /.git/config,
 * /wp-login.php and the like. Before this guard, any of those paths without a
 * file extension fell through to the SPA fallback and came back 200 with the
 * HTML shell, which tells a scanner the host is worth probing harder.
 *
 *  • A scanner path always gets a plain 404, before any other middleware.
 *  • An IP that sends `MM_GUARD_PROBE_STRIKES` (default 5) of them inside ten
 *    minutes is blocked for `MM_GUARD_BLOCK_MIN` (default 60) minutes and gets
 *    403 on every request, API and WebSocket included.
 *  • `MM_GUARD_ALLOW_IPS` (comma separated) is never blocked.
 *
 * The key is `req.ip`, which reflects the real client because `trust proxy` is
 * set to one hop (Railway's edge). IPv6 clients are counted per /64. State is in
 * memory, matching the single-replica deployment.
 */
export const PROBE =
  /(^|\/)\.(env|git|svn|hg|aws|ssh|DS_Store|htaccess|htpasswd|npmrc|git-credentials)([./]|$)|^\/(wp-admin|wp-login\.php|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|cgi-bin|vendor\/phpunit|actuator|server-status|boaform|HNAP1)(\/|$)|\.\.(\/|%2f|\\)|%2e%2e|\/etc\/passwd|\.(php|asp|aspx|jsp|cgi|bak|sql|old|swp)$/i;

const num = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const STRIKES = num('MM_GUARD_PROBE_STRIKES', 5);
const WINDOW_MS = 10 * 60_000;
const BLOCK_MS = num('MM_GUARD_BLOCK_MIN', 60) * 60_000;
const ALLOW = new Set(
  String(process.env.MM_GUARD_ALLOW_IPS ?? '')
    .split(',')
    .map((ip) => ip.trim())
    .filter(Boolean),
);

const blocks = new Map<string, number>();
const strikes = new Map<string, number[]>();

function keyFor(ip: string): string {
  const plain = ip.replace(/^::ffff:/, '');
  return plain.includes(':') ? `${plain.split(':').slice(0, 4).join(':')}::/64` : plain;
}

function sweep(now: number): void {
  if (blocks.size + strikes.size < 5000) return;
  for (const [key, until] of blocks) if (until <= now) blocks.delete(key);
  for (const [key, times] of strikes) if (!times.some((t) => now - t < WINDOW_MS)) strikes.delete(key);
}

export function scannerGuard() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    if (ALLOW.has(ip)) {
      next();
      return;
    }
    const key = keyFor(ip);
    const now = Date.now();
    sweep(now);

    const until = blocks.get(key);
    if (until && until > now) {
      res.status(403).type('text/plain').send('Forbidden');
      return;
    }
    if (until) blocks.delete(key);

    const rawPath = String(req.originalUrl ?? req.url ?? '').split('?')[0];
    if (PROBE.test(req.path) || PROBE.test(rawPath)) {
      const recent = (strikes.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
      recent.push(now);
      strikes.set(key, recent);
      if (recent.length >= STRIKES) {
        blocks.set(key, now + BLOCK_MS);
        strikes.delete(key);
        console.warn(`[scanner-guard] blocked ${key} for ${BLOCK_MS / 60_000} min after ${recent.length} scanner requests`);
      }
      res.status(404).type('text/plain').set('Cache-Control', 'no-store').send('Not found');
      return;
    }
    next();
  };
}

