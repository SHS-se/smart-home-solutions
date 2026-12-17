import { secretApiKey } from './supabase-keys.ts';

/** Credentials for the explicitly authorized, private TEST diagnostic endpoint. */
export const PROBE_PROJECT = 'vxqpgbzseckgceopitpm';
export async function testProbeServiceKey(): Promise<string> {
  const result = await new Deno.Command('supabase', {
    args: ['projects', 'api-keys', '--project-ref', PROBE_PROJECT, '--reveal', '--output', 'json'],
    stdout: 'piped',
    stderr: 'null',
  }).output();
  if (!result.success) throw new Error('Could not read TEST probe credentials.');
  const key = secretApiKey(JSON.parse(new TextDecoder().decode(result.stdout)));
  if (!key) throw new Error('TEST secret key is unavailable.');
  return key;
}
