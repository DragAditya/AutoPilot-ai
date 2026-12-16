import { useCallback, useEffect, useRef, useState } from 'react';
import { approveOrigin, inspectUrl, requestHostAccess } from '@/core/net';
import { type LearnErrorCode, type LearnProgress, type LearnResult, LearnError, learnFromInput, learnFromText } from '@/integrations/learn';
import { errorMessage } from '@/ui/format';

export const URL_INPUT = /^https?:\/\/\S+$/i;

export interface LearnFailure {
  message: string;
  code?: LearnErrorCode;
  /** The documentation link that was being read, when there was one. */
  url?: string;
}

/** Check a pasted link before anything is fetched. */
export function checkDocsUrl(text: string): { ok: true; origin: string } | { ok: false; reason: string } {
  const v = inspectUrl(text);
  if (!v.ok || !v.url) return { ok: false, reason: v.reason ?? 'That address cannot be used.' };
  if (v.loopback) return { ok: false, reason: 'Addresses on this computer cannot be read as documentation.' };
  return { ok: true, origin: v.url.origin };
}

const isAbort = (e: unknown, signal: AbortSignal) => signal.aborted || (e instanceof DOMException && e.name === 'AbortError');

/**
 * Runs the learner with live progress. `run` must be called straight from a
 * click: for a link, the first thing it awaits is the browser's host-access
 * prompt, which needs the click's user gesture.
 */
export function useLearn() {
  const [steps, setSteps] = useState<LearnProgress[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<LearnFailure | null>(null);
  const [result, setResult] = useState<LearnResult | null>(null);
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => () => ctrl.current?.abort(), []);

  const start = () => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setBusy(true);
    setFailure(null);
    setResult(null);
    setSteps([]);
    return c;
  };

  const finish = async (c: AbortController, url: string | undefined, work: () => Promise<LearnResult>): Promise<LearnResult | null> => {
    try {
      const r = await work();
      if (c.signal.aborted) return null;
      setResult(r);
      return r;
    } catch (e) {
      if (isAbort(e, c.signal)) setFailure({ message: 'Stopped. Nothing was saved.' });
      else setFailure({ message: errorMessage(e, 'The API could not be understood.'), code: e instanceof LearnError ? e.code : undefined, url });
      return null;
    } finally {
      if (ctrl.current === c) {
        ctrl.current = null;
        setBusy(false);
      }
    }
  };

  const onProgress = (p: LearnProgress) => setSteps((s) => [...s, p]);

  const run = useCallback(async (input: string): Promise<LearnResult | null> => {
    const text = input.trim();
    let origin: string | undefined;
    if (URL_INPUT.test(text)) {
      const check = checkDocsUrl(text);
      if (!check.ok) {
        setFailure({ message: check.reason, code: 'fetch_failed' });
        return null;
      }
      origin = check.origin;
    }
    const c = start();
    return finish(c, origin ? text : undefined, async () => {
      if (origin) {
        // First await of the click: the browser only shows this prompt during a user gesture.
        const granted = await requestHostAccess(origin);
        if (!granted) throw new LearnError(`The browser did not give AutoPilot access to ${origin}, so the documentation cannot be read.`, 'not_approved');
        await approveOrigin(text, 'docs');
      }
      return learnFromInput(text, { onProgress, signal: c.signal });
    });
  }, []);

  const runText = useCallback(async (pageText: string, sourceUrl: string): Promise<LearnResult | null> => {
    const check = checkDocsUrl(sourceUrl.trim());
    if (!check.ok) {
      setFailure({ message: `The documentation link is needed so the result can be checked against it. ${check.reason}`, code: 'not_recognised' });
      return null;
    }
    const c = start();
    return finish(c, sourceUrl.trim(), () => learnFromText(pageText, sourceUrl.trim(), { onProgress, signal: c.signal }));
  }, []);

  const cancel = useCallback(() => ctrl.current?.abort(), []);

  const reset = useCallback(() => {
    ctrl.current?.abort();
    ctrl.current = null;
    setBusy(false);
    setFailure(null);
    setResult(null);
    setSteps([]);
  }, []);

  return { steps, busy, failure, result, run, runText, cancel, reset };
}

export type Learner = ReturnType<typeof useLearn>;
