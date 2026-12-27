/**
 * No-op schema migration: v1.4.0 → v1.4.1.
 *
 * v1.4.1 fixes Cloudflare Pages publishing and backup restore behavior.
 * The on-disk dashboard schema is unchanged.
 *
 * This migration exists so the registry has an explicit entry for the new
 * version, satisfying the `check-migrations` CI contract.
 */
export function migrateOneFourOne(data: Record<string, unknown>): Record<string, unknown> {
  return { ...data };
}
