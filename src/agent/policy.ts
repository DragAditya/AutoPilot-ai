import type { Settings } from '@/core/settings';

/**
 * The permission layer. Every side effect an agent wants to cause is
 * described as an ActionRequest and judged here, in ordinary code.
 *
 * The model never decides whether something is allowed. It can only ask for
 * an action; this function answers allow, ask the user, or deny. Nothing a
 * web page, document or API response says can change the answer, because
 * none of that text is an input to this function.
 */

export type ClickKind = 'submit' | 'next' | 'payment' | 'consent' | 'destructive' | 'link' | 'button';

export type ActionRequest =
  | { kind: 'read_memory' }
  | { kind: 'read_page'; origin: string }
  | { kind: 'remember'; sensitivity: 'public' | 'personal' | 'sensitive' }
  | { kind: 'forget'; scope: 'fact' | 'category' | 'entity' | 'everything' }
  | { kind: 'fill'; origin: string; fields: number; sensitiveFields: number }
  | { kind: 'click'; origin: string; clickKind: ClickKind; label: string }
  | { kind: 'navigate'; from?: string; to: string }
  | { kind: 'upload'; origin: string; docName: string; docSensitivity: 'personal' | 'sensitive' }
  | { kind: 'api_call'; integration: string; safe: boolean; origin: string }
  | { kind: 'add_integration'; origin: string }
  | { kind: 'read_document' }
  | { kind: 'track_application' };

export interface PolicyContext {
  settings: Settings;
  /** True when the action is a direct consequence of something the user just asked for. */
  userInitiated: boolean;
  /** Where the task started. Personal data is not typed into a different site without asking. */
  taskOrigin?: string;
}

export type Decision =
  | { effect: 'allow' }
  | { effect: 'ask'; reason: string; severity: 'normal' | 'high' }
  | { effect: 'deny'; reason: string };

const allow: Decision = { effect: 'allow' };
const ask = (reason: string, severity: 'normal' | 'high' = 'normal'): Decision => ({ effect: 'ask', reason, severity });
const deny = (reason: string): Decision => ({ effect: 'deny', reason });

export function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function siteListed(list: string[], origin: string): boolean {
  const host = hostOf(origin);
  return !!host && list.some((s) => host === s || host.endsWith(`.${s}`));
}

const SIDE_EFFECTS = new Set<ActionRequest['kind']>(['fill', 'click', 'navigate', 'upload', 'api_call', 'add_integration', 'forget']);

export function decide(req: ActionRequest, ctx: PolicyContext): Decision {
  const { settings } = ctx;
  if (SIDE_EFFECTS.has(req.kind)) {
    if (!settings.enabled) return deny('AutoPilot is switched off.');
    if (settings.paused) return deny('The agent is paused.');
  }
  const origin = 'origin' in req ? req.origin : undefined;
  if (origin && req.kind !== 'api_call' && req.kind !== 'add_integration' && siteListed(settings.blockedSites, origin)) {
    return deny(`You blocked AutoPilot on ${hostOf(origin)}.`);
  }

  switch (req.kind) {
    case 'read_memory':
    case 'read_document':
    case 'track_application':
      return allow;

    case 'read_page':
      return settings.enabled ? allow : deny('AutoPilot is switched off.');

    case 'remember':
      // Saving what the user said is the point of the product; anything
      // extracted or inferred is queued for review by the memory engine itself.
      return allow;

    case 'forget':
      return ask(
        req.scope === 'everything' ? 'This deletes everything AutoPilot remembers about you.' : 'This permanently deletes remembered information.',
        req.scope === 'fact' ? 'normal' : 'high',
      );

    case 'fill': {
      if (ctx.taskOrigin && ctx.taskOrigin !== req.origin) {
        return ask(`This would type your details into ${hostOf(req.origin)}, which is not the site this task started on.`, 'high');
      }
      if (req.sensitiveFields > 0) {
        return ask(`${req.sensitiveFields} of these fields would receive sensitive details such as ID numbers or salary.`, 'high');
      }
      if (settings.autonomy === 'ask') return ask('You asked to approve every fill.');
      if (ctx.userInitiated) return allow;
      if (settings.autonomy === 'auto' && siteListed(settings.trustedSites, req.origin)) return allow;
      return ask(`Fill ${req.fields} field${req.fields === 1 ? '' : 's'} on ${hostOf(req.origin)}?`);
    }

    case 'click': {
      // These never run on the model's say-so, at any automation level.
      if (req.clickKind === 'payment') return ask(`"${req.label}" looks like it makes a payment.`, 'high');
      if (req.clickKind === 'submit') return ask(`"${req.label}" submits this form. Check it before it goes.`, 'high');
      if (req.clickKind === 'consent') return ask(`"${req.label}" agrees to terms or a declaration on your behalf.`, 'high');
      if (req.clickKind === 'destructive') return ask(`"${req.label}" looks like it deletes or cancels something.`, 'high');
      if (ctx.taskOrigin && ctx.taskOrigin !== req.origin) return ask(`This clicks on ${hostOf(req.origin)}, a different site from where the task started.`);
      if (settings.autonomy === 'ask') return ask(`Click "${req.label}"?`);
      return allow;
    }

    case 'navigate': {
      let to: URL;
      try {
        to = new URL(req.to);
      } catch {
        return deny('That is not a valid address.');
      }
      if (to.protocol !== 'https:' && to.protocol !== 'http:') return deny('Only web pages can be opened.');
      if (siteListed(settings.blockedSites, to.origin)) return deny(`You blocked AutoPilot on ${to.hostname}.`);
      if (req.from && new URL(req.from).origin === to.origin && settings.autonomy !== 'ask') return allow;
      return ask(`Open ${to.hostname}?`);
    }

    case 'upload':
      return ask(
        req.docSensitivity === 'sensitive'
          ? `Upload "${req.docName}" to ${hostOf(req.origin)}? It is marked as a sensitive document.`
          : `Upload "${req.docName}" to ${hostOf(req.origin)}?`,
        req.docSensitivity === 'sensitive' ? 'high' : 'normal',
      );

    case 'api_call':
      if (req.safe) return allow;
      return ask(`${req.integration} would change or send something on ${hostOf(req.origin)}, not just read.`, 'high');

    case 'add_integration':
      return ask(`Let AutoPilot read documentation from ${hostOf(req.origin)}?`);
  }
}

/** Words that mark a button as consequential, used as a second check on what the page reports. */
const CONSEQUENTIAL: [RegExp, ClickKind][] = [
  [/\b(pay|purchase|buy|checkout|place order|subscribe|donate|upgrade plan)\b/i, 'payment'],
  [/\b(submit|apply|send|register|sign ?up|finish|complete|confirm|enrol|enroll|proceed to submit|final)\b/i, 'submit'],
  [/\b(i agree|agree|accept|consent|declare|certify|authori[sz]e|e-?sign|signature|terms)\b/i, 'consent'],
  [/\b(delete|remove|withdraw|cancel application|deactivate|close account|unsubscribe|revoke)\b/i, 'destructive'],
];

/**
 * Take the stricter of what the content script reported and what the label
 * says. A page cannot talk its way down to a harmless class.
 */
export function strictestClickKind(reported: ClickKind, label: string): ClickKind {
  const rank: Record<ClickKind, number> = { payment: 5, destructive: 4, consent: 3, submit: 2, next: 1, button: 0, link: 0 };
  let best = reported;
  for (const [re, kind] of CONSEQUENTIAL) if (re.test(label) && rank[kind] > rank[best]) best = kind;
  return best;
}
