import { useState } from 'react';
import { ArrowLeft, CircleAlert, ExternalLink, Send } from 'lucide-react';
import type { Integration, TestResult } from '@/integrations/model';
import { testIntegration } from '@/integrations/registry';
import { absoluteTime, errorMessage, hostOf, plural, shortDate } from '@/ui/format';
import { Badge, Button, Card, EmptyState, KeyValue, Notice, Section, Spinner, Tabs, cx, tabPanelProps } from '@/ui/kit';
import { CredentialsTab } from './CredentialsTab';
import { SettingsTab } from './SettingsTab';
import { TryItTab } from './TryItTab';
import { SOURCE_LABEL, StatusBadge, Time, authInWords, endpointLabel, isWebLink, openExternal } from './shared';

type TabId = 'overview' | 'credentials' | 'test' | 'try' | 'history' | 'settings';

export function IntegrationDetail({ it, onBack }: { it: Integration; onBack: () => void }) {
  const [tab, setTab] = useState<TabId>(it.status === 'needs_credentials' ? 'credentials' : 'overview');
  const idBase = `integration-${it.id}`;

  return (
    <div>
      <Button variant="ghost" size="sm" icon={ArrowLeft} onClick={onBack} className="-ml-2.5 mb-4">
        All integrations
      </Button>
      <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">{it.spec.name}</h1>
            <StatusBadge status={it.status} />
          </div>
          <p className="mt-1.5 text-[13px] text-ink-soft">
            <span className="font-mono text-xs">{hostOf(it.spec.baseUrl)}</span> · {plural(it.spec.endpoints.length, 'endpoint')}
            {it.lastOkAt ? (
              <>
                {' '}
                · last worked <Time at={it.lastOkAt} />
              </>
            ) : null}
          </p>
        </div>
      </header>

      <Tabs<TabId>
        idBase={idBase}
        label={`${it.spec.name} sections`}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'overview', label: 'Overview' },
          { id: 'credentials', label: 'Credentials' },
          { id: 'test', label: 'Test' },
          { id: 'try', label: 'Try it' },
          { id: 'history', label: 'History' },
          { id: 'settings', label: 'Settings' },
        ]}
      />
      <div {...tabPanelProps(idBase, tab)} className="pt-6 outline-none">
        {tab === 'overview' && <OverviewTab it={it} />}
        {tab === 'credentials' && <CredentialsTab it={it} />}
        {tab === 'test' && <TestTab it={it} />}
        {tab === 'try' && <TryItTab it={it} />}
        {tab === 'history' && <HistoryTab it={it} />}
        {tab === 'settings' && <SettingsTab it={it} onDeleted={onBack} />}
      </div>
    </div>
  );
}

// --- Overview -------------------------------------------------------------------

function OverviewTab({ it }: { it: Integration }) {
  const spec = it.spec;
  return (
    <>
      <Section title="About">
        <p className="mb-5 max-w-2xl text-[13px] leading-[1.55] text-ink">{spec.description || <span className="text-ink-soft">The source did not describe what this API does.</span>}</p>
        <KeyValue
          items={[
            ...(spec.provider ? [{ label: 'Made by', value: spec.provider }] : []),
            { label: 'API address', value: <span className="font-mono text-xs break-all">{spec.baseUrl}</span> },
            { label: 'Sign-in', value: authInWords(spec.auth) },
            { label: 'Version', value: `Version ${it.version}${it.version > 1 ? ', updated' : ''} · added ${shortDate(it.createdAt)}` },
            { label: 'Learned from', value: SOURCE_LABEL[it.sourceKind] },
            {
              label: 'Documentation',
              value: it.docsUrl ? (
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs break-all">{it.docsUrl}</span>
                  {isWebLink(it.docsUrl) && (
                    <Button size="sm" icon={ExternalLink} onClick={() => openExternal(it.docsUrl!)}>
                      Open documentation
                    </Button>
                  )}
                </span>
              ) : (
                <span className="text-ink-soft">No documentation link was given.</span>
              ),
            },
            { label: 'Changes allowed', value: it.permissions.allowWrites ? 'Yes, after your approval each time' : 'No, it can only read data' },
          ]}
        />
      </Section>
      {spec.capabilities.length > 0 && (
        <Section title="What you can do with it">
          <ul className="list-disc pl-5 text-[13px] leading-[1.55] text-ink-soft">
            {spec.capabilities.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

// --- Test -----------------------------------------------------------------------

function TestResultLine({ r, it }: { r: TestResult; it: Integration }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={r.ok ? 'ok' : 'danger'}>{r.ok ? 'Passed' : 'Failed'}</Badge>
        <Time at={r.at} />
        {r.status !== undefined && <span className="text-xs text-ink-soft">HTTP {r.status}</span>}
        {r.latencyMs !== undefined && <span className="text-xs text-ink-soft tabular-nums">{r.latencyMs} ms</span>}
        {r.endpointId && <span className="font-mono text-xs text-ink-faint">{endpointLabel(it, r.endpointId)}</span>}
      </div>
      <p className={cx('text-[13px] leading-[1.55]', r.ok ? 'text-ink' : 'text-danger')}>{r.message}</p>
    </div>
  );
}

function TestTab({ it }: { it: Integration }) {
  const [running, setRunning] = useState(false);
  const [last, setLast] = useState<TestResult | null>(null);
  const [error, setError] = useState('');

  const run = async () => {
    setRunning(true);
    setError('');
    setLast(null);
    try {
      setLast(await testIntegration(it.id));
    } catch (e) {
      setError(errorMessage(e, 'The test could not run.'));
    } finally {
      setRunning(false);
    }
  };

  const tests = [...it.tests].reverse();

  return (
    <>
      <Section
        title="Connection test"
        description="Sends one real request to the API, using a read-only action where there is one, to prove the address and your key work. The integration is only marked as working when the API answers successfully."
      >
        <Card className="flex flex-col gap-4">
          <div>
            <Button variant="primary" icon={Send} onClick={run} loading={running}>
              Send a real test request
            </Button>
          </div>
          <div aria-live="polite">
            {running ? (
              <span className="inline-flex items-center gap-2 text-[13px] text-ink-soft">
                <Spinner /> Waiting for {it.spec.name} to answer
              </span>
            ) : error ? (
              <Notice tone="danger" icon={CircleAlert}>
                <p>{error}</p>
              </Notice>
            ) : last ? (
              <TestResultLine r={last} it={it} />
            ) : null}
          </div>
        </Card>
      </Section>
      <Section title="Recent tests">
        {tests.length === 0 ? (
          <EmptyState title="No tests yet" body="Results appear here after the first test request." />
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {tests.map((r, i) => (
              <li key={`${r.at}-${i}`} className="px-4 py-3">
                <TestResultLine r={r} it={it} />
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

// --- History ----------------------------------------------------------------------

function HistoryTab({ it }: { it: Integration }) {
  const tests = [...it.tests].reverse();
  const errors = [...it.errors].reverse();
  return (
    <>
      <Section title="Tests" description="The most recent connection tests, newest first.">
        {tests.length === 0 ? (
          <p className="text-[13px] text-ink-soft">No tests have been run.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {tests.map((r, i) => (
              <li key={`${r.at}-${i}`} className="px-4 py-3">
                <TestResultLine r={r} it={it} />
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Errors" description="Requests that failed, newest first. Keys and tokens are never recorded here.">
        {errors.length === 0 ? (
          <p className="text-[13px] text-ink-soft">No errors have been recorded.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {errors.map((e, i) => (
              <li key={`${e.at}-${i}`} className="flex flex-col gap-1 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <time dateTime={new Date(e.at).toISOString()} className="text-xs text-ink-soft">
                    {absoluteTime(e.at)}
                  </time>
                  {e.endpointId && <span className="font-mono text-xs text-ink-faint">{endpointLabel(it, e.endpointId)}</span>}
                </div>
                <p className="text-[13px] leading-[1.55] text-ink">{e.message}</p>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
