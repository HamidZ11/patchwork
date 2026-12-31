import { z } from 'zod';

/**
 * Parsers for JSON columns that are written by one process and read by
 * another. A stored row can be older than the code, cut off, or edited by
 * hand, so it is parsed on the way out, never cast. Unknown extra fields are
 * ignored; a missing or wrong one makes the whole value unreadable.
 */

/**
 * `patch_attempts.postcondition_result`: the checks run on a prepared fix.
 * Preparing a fix always saves at least one per changed file, so an empty
 * list is a lost result, not a fix that needed no checks.
 */
export const postconditionChecksSchema = z
  .array(z.object({ name: z.string(), passed: z.boolean(), detail: z.string() }))
  .min(1);
export type PostconditionCheck = z.infer<typeof postconditionChecksSchema>[number];

const commandSchema = z.object({ executable: z.string(), args: z.array(z.string()) });

/**
 * `verification_runs.manifest`: exactly what the sandbox ran.
 *
 * Server-generated only, never accepted from client input -- see
 * docs/verification.md. Every field here is either derived from
 * repository evidence (package manager, Node version, script names) or
 * fixed Patchwork policy (timeouts, network, the four recognized step
 * kinds). No field allows an arbitrary command string to be supplied by
 * a caller; `commands[].args` is always constructed from a small,
 * hardcoded allowlist (see the worker's verification/manifest.ts).
 */
export const verificationManifestSchema = z.object({
  version: z.literal(1),
  workingDirectory: z.string(),
  runtime: z.object({
    node: z.object({ version: z.string(), source: z.enum(['repository', 'patchwork_default']) }),
    packageManager: z.object({
      name: z.enum(['npm', 'pnpm', 'yarn']),
      version: z.string().nullable(),
    }),
  }),
  patch: z.object({ patchAttemptId: z.string(), diffSha256: z.string() }),
  installCommand: commandSchema,
  commands: z.array(
    commandSchema.extend({ kind: z.enum(['typecheck', 'test']), timeoutMs: z.number() }),
  ),
  timeoutPolicy: z.object({ perCommandMs: z.number(), totalMs: z.number() }),
  networkPolicy: z.object({
    install: z.object({ mode: z.literal('allowlist'), allowedHosts: z.array(z.string()) }),
    verify: z.object({ mode: z.literal('deny-all') }),
  }),
});
export type VerificationManifest = z.infer<typeof verificationManifestSchema>;

export type StoredJson<T> =
  | { readable: true; value: T }
  /** Which fields were wrong, and how: safe to log. */
  | { readable: false; unreadableFields: string[] };

/**
 * Parses a stored value, or names the fields that stopped it. Never zod's own
 * messages: some of them quote the value, and stored values can hold details
 * of customer code.
 */
export function readStoredJson<T>(schema: z.ZodType<T>, stored: unknown): StoredJson<T> {
  const result = schema.safeParse(stored);
  if (result.success) return { readable: true, value: result.data };
  return {
    readable: false,
    unreadableFields: result.error.issues
      .slice(0, 20)
      .map((issue) => `${issue.path.join('.') || '(whole value)'}: ${issue.code}`),
  };
}
