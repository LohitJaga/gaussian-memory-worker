// Identity profile tools: read and write the CLAUDE.md profile kept in KV.
// Split out of tools.ts with behavior unchanged; tools.ts maps each tool name to its handler.
import type { Env } from '../types';

/**
 * identity_profile_get: Retrieve the stored CLAUDE.md identity profile from KV.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleIdentityProfileGet(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  const content = await env.KV.get('IDENTITY_PROFILE') ?? '';
  return content;
}

/**
 * identity_profile_set: Store CLAUDE.md identity profile content in KV for cross-device sync.
 * @param args tool arguments, required fields already checked by missingArgsError
 * @param env worker bindings (D1, Vectorize, KV, Workers AI)
 * @param ctx execution context, for background work via waitUntil
 * @returns the text result shown to the caller
 */
export async function handleIdentityProfileSet(args: any, env: Env, ctx?: ExecutionContext): Promise<string> {
  await env.KV.put('IDENTITY_PROFILE', args.content as string);
  return `Identity profile stored (${(args.content as string).length} chars)`;
}
