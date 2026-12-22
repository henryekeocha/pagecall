export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export function evaluateRateLimit(
  timestamps: number[],
  now: number,
  limit: number,
  windowMs: number,
): RateLimitResult {
  const recent = timestamps.filter((ts) => now - ts < windowMs);
  if (recent.length >= limit) {
    const oldest = Math.min(...recent);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
    };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length - 1),
    retryAfterSec: 0,
  };
}

export function pruneWindow(timestamps: number[], now: number, windowMs: number): number[] {
  return timestamps.filter((ts) => now - ts < windowMs);
}

export function callDurationExceeded(
  startedAt: number | null,
  now: number,
  maxSec: number,
): boolean {
  if (!startedAt) return false;
  return now - startedAt >= maxSec * 1000;
}
