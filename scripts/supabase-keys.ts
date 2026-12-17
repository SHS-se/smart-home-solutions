/** Shape shared by `supabase projects api-keys --output json` rows. */
interface ApiKeyRow { name?: unknown; api_key?: unknown }

/**
 * The project's secret key, which replaces the legacy service_role key. Prefers
 * the one named "default", the key edge functions receive. Without --reveal the
 * CLI masks secret keys; a masked value does not match and is never returned.
 */
export function secretApiKey(rows: unknown): string | undefined {
  if (!Array.isArray(rows)) return undefined;
  const secrets = rows.filter((row: ApiKeyRow | null): row is { name?: unknown; api_key: string } =>
    typeof row?.api_key === 'string' && /^sb_secret_[A-Za-z0-9_-]+$/.test(row.api_key));
  return (secrets.find(row => row.name === 'default') ?? secrets[0])?.api_key;
}
