import { useEffect, useState } from 'react';
import { requestHostAccess } from '@/core/net';
import type { Integration } from '@/integrations/model';
import { createIntegration, setCredential } from '@/integrations/registry';
import { errorMessage } from '@/ui/format';
import { Button, Card, LiveText, useToast } from '@/ui/kit';
import { LearnSource } from './LearnSource';
import { LearnReview } from './Review';
import { originOf } from './shared';
import { useLearn } from './useLearn';

export const EXAMPLE_PLACEHOLDER = 'For example: https://api-docs.deepseek.com/';

/** Paste a source, watch it being read, review the result, then add it. */
export function AddIntegration({ onAdded }: { onAdded: (it: Integration) => void }) {
  const toast = useToast();
  const learner = useLearn();
  const [round, setRound] = useState(0);
  const [baseConfirmed, setBaseConfirmed] = useState(false);
  const [saveKey, setSaveKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const result = learner.result;

  useEffect(() => {
    setBaseConfirmed(false);
    setSaveKey(false);
    setStatus('');
  }, [result]);

  const blocked = !!result?.needsBaseUrlConfirmation && !baseConfirmed;
  const wantsKey = !!result?.foundSecret && saveKey && result.spec.auth.type !== 'none';

  const add = async () => {
    if (!result || blocked) return;
    setSaving(true);
    setStatus('');
    try {
      const origin = originOf(result.spec.baseUrl);
      // Asked first, while the click still counts as a user gesture.
      const granted = wantsKey && origin ? await requestHostAccess(origin) : true;
      let it = await createIntegration(result);
      let keyNote = '';
      if (wantsKey && result.foundSecret) {
        if (!granted) keyNote = ` The key was not saved because the browser did not give access to ${origin}. Add it in Credentials.`;
        else {
          try {
            it = await setCredential(it.id, result.foundSecret);
            keyNote = ' The key from the example was saved in your vault.';
          } catch (e) {
            keyNote = ` The key was not saved: ${errorMessage(e)}`;
          }
        }
      }
      toast.show(`Added ${it.spec.name}.${keyNote}`, keyNote && !keyNote.startsWith(' The key from') ? 'warn' : 'ok');
      learner.reset();
      setRound((r) => r + 1);
      onAdded(it);
    } catch (e) {
      setStatus(errorMessage(e, 'The integration could not be added.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="flex flex-col gap-5">
      <div hidden={!!result}>
        <LearnSource key={round} learner={learner} placeholder={EXAMPLE_PLACEHOLDER} />
      </div>
      {result && (
        <>
          <div>
            <h3 className="text-sm font-semibold text-ink">Check what was found</h3>
            <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">Nothing is saved yet. Look over the details below, then add the integration.</p>
          </div>
          <LearnReview result={result} baseConfirmed={baseConfirmed} onBaseConfirmed={setBaseConfirmed} saveKey={saveKey} onSaveKey={setSaveKey} />
          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
            <Button variant="primary" onClick={add} loading={saving} disabled={blocked}>
              Add integration
            </Button>
            <Button variant="ghost" onClick={learner.reset} disabled={saving}>
              Start again
            </Button>
            {blocked && <span className="text-xs text-warn">Confirm the API address above to continue.</span>}
          </div>
          <LiveText tone="danger">{status}</LiveText>
        </>
      )}
    </Card>
  );
}
