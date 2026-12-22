/** 2001-01-01T00:00:00Z in Unix milliseconds. */
const APPLE_EPOCH_MS = 978_307_200_000n;

/** Converts nanoseconds since 2001-01-01 UTC to ISO 8601. Zero means unset. */
export function appleTimeToIso(nanoseconds: bigint): string | null {
  if (nanoseconds === 0n) return null;
  const date = new Date(Number(nanoseconds / 1_000_000n + APPLE_EPOCH_MS));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function msToAppleTime(ms: number): bigint {
  return (BigInt(ms) - APPLE_EPOCH_MS) * 1_000_000n;
}
