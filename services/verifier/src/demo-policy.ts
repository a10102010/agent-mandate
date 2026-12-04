/**
 * Public live demo (north7.ai/mandate.html#demo) policy.
 *
 * Orders of the demo merchants go through the normal POST /verify, with extra rules:
 *  - the mandate must be restricted to exactly ["demo.fivefield"]
 *  - the mandate must be valid for at most 10 minutes (and not beyond now + 10 min)
 *  - maxTotal ≤ 100000 (1000.00 in minor units)
 *  - per-IP rate limit (separate from nginx's general limit)
 *  - the verdict is stored with test = true (excluded from public counts)
 * A policy violation is answered with 400/429 and creates no verdict.
 */
export const DEMO_MERCHANT = process.env.DEMO_MERCHANT ?? 'demo.fivefield';
export const DEMO_MERCHANTS = new Set(
  (process.env.DEMO_MERCHANTS ?? `${DEMO_MERCHANT},demo-other.fivefield`).split(',').map((s) => s.trim()).filter(Boolean),
);
export const DEMO_MAX_VALIDITY_SEC = 600;
export const DEMO_MAX_TOTAL = 100_000;
const LIMIT_PER_MINUTE = Number(process.env.DEMO_RATE_PER_MINUTE ?? 30);

export function isDemoRequest(signedMandate: any, signedOrder: any): boolean {
  const merchants: unknown = signedMandate?.mandate?.constraints?.merchants;
  return DEMO_MERCHANTS.has(signedOrder?.merchant)
    || (Array.isArray(merchants) && merchants.some((m) => DEMO_MERCHANTS.has(m)));
}

export function demoPolicyError(signedMandate: any, now: number): string | null {
  const m = signedMandate?.mandate;
  if (!m) return 'missing mandate';
  const merchants = m.constraints?.merchants;
  if (!(Array.isArray(merchants) && merchants.length === 1 && merchants[0] === DEMO_MERCHANT)) {
    return `demo mandates must be restricted to merchants ["${DEMO_MERCHANT}"]`;
  }
  if (!Number.isSafeInteger(m.validFrom) || !Number.isSafeInteger(m.validUntil)) return 'invalid validity window';
  if (m.validUntil - m.validFrom > DEMO_MAX_VALIDITY_SEC) return 'demo mandates may be valid for at most 10 minutes';
  if (m.validUntil > now + DEMO_MAX_VALIDITY_SEC) return 'demo mandates may not be valid beyond now + 10 minutes';
  if (typeof m.constraints?.maxTotal !== 'number' || m.constraints.maxTotal > DEMO_MAX_TOTAL) return `demo maxTotal must be ≤ ${DEMO_MAX_TOTAL}`;
  return null;
}

/** Fixed-window per-IP limiter (in memory; one verifier instance). */
const windows = new Map<string, { start: number; count: number }>();
export function demoRateLimited(ip: string, nowMs = Date.now()): boolean {
  const w = windows.get(ip);
  if (!w || nowMs - w.start >= 60_000) {
    windows.set(ip, { start: nowMs, count: 1 });
    if (windows.size > 10_000) for (const [k, v] of windows) if (nowMs - v.start >= 60_000) windows.delete(k);
    return false;
  }
  w.count += 1;
  return w.count > LIMIT_PER_MINUTE;
}
export function _resetDemoLimiter() { windows.clear(); }
