/**
 * No-op schema migration: v1.3.2 → v1.4.0.
 *
 * v1.4.0 adds `install-skill` and `update-skill` and hardens backup restore
 * and the release workflow. The on-disk dashboard schema is unchanged.
 *
 * This migration exists so the registry has an explicit entry for the new
 * version, satisfying the `check-migrations` CI contract.
 */
export function migrateOneFourZero(data: Record<string, unknown>): Record<string, unknown> {
  return { ...data };
}
