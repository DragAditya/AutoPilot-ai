import { z } from 'zod';
import { kv } from './kv';

/**
 * Non-sensitive preferences. Stored in chrome.storage.local so they are
 * readable while the vault is locked (the popup needs them). Nothing here
 * is personal data or a credential.
 */
export const AUTONOMY_LEVELS = ['ask', 'assist', 'auto'] as const;

export const TASK_KINDS = ['chat', 'reasoning', 'extraction', 'classification', 'vision', 'coding'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

const routeSchema = z.object({ providerId: z.string(), model: z.string() });

export const settingsSchema = z.object({
  /** Master switch from the popup. Off means no page analysis at all. */
  enabled: z.boolean().default(true),
  /** Agent pause switch: running tasks stop at the next step. */
  paused: z.boolean().default(false),
  /**
   * ask    - never touch a page until asked.
   * assist - notice forms and offer to fill them (default).
   * auto   - fill ordinary fields on sites the user has trusted.
   * Submitting, paying, signing and uploading identity documents always
   * need a yes, at every level.
   */
  autonomy: z.enum(AUTONOMY_LEVELS).default('assist'),
  trustedSites: z.array(z.string()).default([]),
  blockedSites: z.array(z.string()).default([]),
  defaultProviderId: z.string().optional(),
  /** Provider order to try when the preferred one fails. */
  fallbackOrder: z.array(z.string()).default([]),
  routes: z.partialRecord(z.enum(TASK_KINDS), routeSchema).default({}),
  costPreference: z.enum(['cheapest', 'balanced', 'best']).default('balanced'),
  limits: z
    .object({
      /** Hard ceiling on model calls per day across all providers. */
      callsPerDay: z.number().int().min(1).max(100000).default(400),
      /** Hard ceiling on tokens per day across all providers. */
      tokensPerDay: z.number().int().min(1000).default(2_000_000),
      /** Most steps a single agent task may take before it must stop and ask. */
      stepsPerTask: z.number().int().min(1).max(200).default(30),
    })
    .default({ callsPerDay: 400, tokensPerDay: 2_000_000, stepsPerTask: 30 }),
  /** Minutes of inactivity before the vault locks itself. 0 = until the browser closes. */
  autoLockMinutes: z.number().int().min(0).max(1440).default(0),
  sync: z
    .object({
      enabled: z.boolean().default(false),
      googleClientId: z.string().default(''),
      lastSyncAt: z.number().default(0),
      lastError: z.string().default(''),
    })
    .default({ enabled: false, googleClientId: '', lastSyncAt: 0, lastError: '' }),
  /** Origins the user has allowed AutoPilot to send requests to. */
  approvedOrigins: z
    .array(
      z.object({
        origin: z.string(),
        purpose: z.enum(['provider', 'integration', 'docs', 'sync']),
        addedAt: z.number(),
        /** A machine-local endpoint (for example Ollama). Explicit opt-in only. */
        local: z.boolean().default(false),
      }),
    )
    .default([]),
  onboarded: z.boolean().default(false),
});

export type Settings = z.infer<typeof settingsSchema>;

const KEY = 'settings';

export async function getSettings(): Promise<Settings> {
  const raw = await kv('local').get<unknown>(KEY);
  const parsed = settingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : settingsSchema.parse({});
}

export async function updateSettings(patch: Partial<Settings> | ((s: Settings) => Partial<Settings>)): Promise<Settings> {
  const current = await getSettings();
  const delta = typeof patch === 'function' ? patch(current) : patch;
  const next = settingsSchema.parse({ ...current, ...delta });
  await kv('local').set(KEY, next);
  return next;
}

export function onSettingsChange(cb: (s: Settings) => void): () => void {
  return kv('local').onChange((key, value) => {
    if (key !== KEY) return;
    const parsed = settingsSchema.safeParse(value ?? {});
    if (parsed.success) cb(parsed.data);
  });
}
