import { CircleAlert, KeyRound } from 'lucide-react';
import type { LearnResult } from '@/integrations/learn';
import type { IntegrationSpec } from '@/integrations/model';
import { plural } from '@/ui/format';
import { KeyValue, Notice, TBody, TD, TH, THead, TR, Table } from '@/ui/kit';
import { Checkbox, EffectTag, MethodTag, SOURCE_LABEL, authInWords, originOf } from './shared';

/**
 * What the learner found, shown before anything is saved. When `previous` is
 * given (an update), changes that matter are called out.
 */
export function LearnReview({
  result,
  baseConfirmed,
  onBaseConfirmed,
  saveKey,
  onSaveKey,
  previous,
}: {
  result: LearnResult;
  baseConfirmed: boolean;
  onBaseConfirmed: (v: boolean) => void;
  saveKey?: boolean;
  onSaveKey?: (v: boolean) => void;
  previous?: IntegrationSpec;
}) {
  const spec = result.spec;
  const reads = spec.endpoints.filter((e) => e.safe && e.method === 'GET').length;
  const changes = spec.endpoints.length - reads;
  const originChanged = previous ? originOf(previous.baseUrl) !== originOf(spec.baseUrl) : false;
  const authChanged = previous ? JSON.stringify(previous.auth) !== JSON.stringify(spec.auth) : false;

  return (
    <div className="flex flex-col gap-5">
      {result.needsBaseUrlConfirmation && (
        <Notice tone="warn" icon={CircleAlert} title="Check the API address before continuing">
          <p>
            The address <span className="font-mono break-all text-ink">{spec.baseUrl}</span> did not appear in the documentation that was read, or is on a different
            site. If it is wrong, your key could be sent to the wrong place. Only continue if you know this is the real address of the API.
          </p>
          <Checkbox className="mt-3" checked={baseConfirmed} onChange={onBaseConfirmed}>
            I have checked that this is the correct address for this API.
          </Checkbox>
        </Notice>
      )}

      {previous && (originChanged || authChanged) && (
        <Notice tone="warn" icon={CircleAlert} title="The address or sign-in method changed">
          <p>
            {originChanged && (
              <>
                The API address changes from <span className="font-mono text-ink">{originOf(previous.baseUrl)}</span> to{' '}
                <span className="font-mono text-ink">{originOf(spec.baseUrl)}</span>.{' '}
              </>
            )}
            {authChanged && <>The sign-in method changes to: {authInWords(spec.auth).toLowerCase()}. </>}
            Your saved key will be removed so it is never sent somewhere new. You can enter it again afterwards.
          </p>
        </Notice>
      )}

      <KeyValue
        items={[
          { label: 'Name', value: <span className="font-medium">{spec.name}</span> },
          ...(spec.provider ? [{ label: 'Made by', value: spec.provider }] : []),
          { label: 'What it does', value: spec.description || <span className="text-ink-soft">The source did not describe it.</span> },
          { label: 'API address', value: <span className="font-mono text-xs break-all">{spec.baseUrl}</span> },
          { label: 'Sign-in', value: authInWords(spec.auth) },
          { label: 'Read from', value: SOURCE_LABEL[result.sourceKind] },
          {
            label: 'Endpoints',
            value: (
              <>
                {plural(spec.endpoints.length, 'endpoint')}: {reads} read data, {changes} can change data
                {previous && <span className="text-ink-soft"> (was {previous.endpoints.length})</span>}
              </>
            ),
          },
          ...(spec.aiProvider ? [{ label: 'AI service', value: 'Looks like an AI chat service. After a successful test it can be used as an AI provider.' }] : []),
        ]}
      />

      {spec.capabilities.length > 0 && (
        <div>
          <h4 className="mb-1.5 text-[13px] font-medium text-ink">What you can do with it</h4>
          <ul className="list-disc pl-5 text-[13px] text-ink-soft">
            {spec.capabilities.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h4 className="mb-1.5 text-[13px] font-medium text-ink">Endpoints found</h4>
        <div className="max-h-80 overflow-y-auto rounded-lg">
          <Table label="Endpoints found">
            <THead>
              <TR>
                <TH>Request</TH>
                <TH>What it does</TH>
                <TH align="right">Effect</TH>
              </TR>
            </THead>
            <TBody>
              {spec.endpoints.map((ep) => (
                <TR key={ep.id}>
                  <TD>
                    <span className="flex items-baseline">
                      <MethodTag method={ep.method} />
                      <span className="font-mono text-xs break-all">{ep.path}</span>
                    </span>
                  </TD>
                  <TD className="text-ink-soft">{ep.summary || '—'}</TD>
                  <TD align="right">
                    <EffectTag ep={ep} />
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      </div>

      {result.notes.length > 0 && (
        <div>
          <h4 className="mb-1.5 text-[13px] font-medium text-ink">Notes</h4>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-[13px] text-ink-soft">
            {result.notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}

      {result.pagesRead.length > 0 && (
        <div>
          <h4 className="mb-1.5 text-[13px] font-medium text-ink">Pages read</h4>
          <ul className="flex flex-col gap-0.5 font-mono text-xs break-all text-ink-soft">
            {result.pagesRead.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      {result.foundSecret && onSaveKey && spec.auth.type !== 'none' && (
        <Notice tone="accent" icon={KeyRound} title="A key was found in the example">
          <p>The pasted example contains what looks like a real key. It is not shown here and is not part of the integration description.</p>
          <Checkbox className="mt-3" checked={!!saveKey} onChange={onSaveKey}>
            Save the key from the example in your vault
          </Checkbox>
        </Notice>
      )}
    </div>
  );
}
