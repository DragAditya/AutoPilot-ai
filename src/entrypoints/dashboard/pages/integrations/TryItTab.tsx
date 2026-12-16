import { type FormEvent, useEffect, useRef, useState } from 'react';
import { CircleAlert, Send, Square } from 'lucide-react';
import { type CallResult, callEndpoint } from '@/integrations/executor';
import type { Endpoint, EndpointParam, Integration } from '@/integrations/model';
import { setAllowWrites } from '@/integrations/registry';
import { errorMessage } from '@/ui/format';
import { Badge, Button, Card, EmptyState, Field, Input, Notice, Section, Select, Spinner, Textarea, Toggle, useToast } from '@/ui/kit';
import { Checkbox, EffectTag, Pre, asText, readsOnly } from './shared';

const LOCATION: Record<EndpointParam['in'], string> = {
  path: 'part of the address',
  query: 'added to the address',
  header: 'sent as a header',
  body: 'sent in the request body',
};

function exampleText(v: unknown): string {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** Turn what was typed into the values the engine expects. Throws plain-language errors. */
function buildArgs(params: EndpointParam[], values: Record<string, string>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const p of params) {
    const raw = values[p.name] ?? '';
    if (raw.trim() === '') continue;
    if (p.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`"${p.name}" must be a number.`);
      args[p.name] = n;
    } else if (p.type === 'boolean') {
      args[p.name] = raw === 'true';
    } else if (p.type === 'object' || p.type === 'array') {
      try {
        args[p.name] = JSON.parse(raw);
      } catch {
        throw new Error(`"${p.name}" must be written as JSON, for example ${p.type === 'array' ? '["a", "b"]' : '{"key": "value"}'}.`);
      }
    } else args[p.name] = raw;
  }
  return args;
}

export function TryItTab({ it }: { it: Integration }) {
  const endpoints = it.spec.endpoints;
  const [endpointId, setEndpointId] = useState(it.spec.testEndpointId ?? endpoints[0]?.id ?? '');
  const endpoint = endpoints.find((e) => e.id === endpointId);

  if (!endpoints.length) return <EmptyState title="No endpoints" body="This integration has no endpoints to try." />;

  return (
    <Section title="Try an endpoint" description="Fill in the details and send a real request. You see exactly what was sent, with keys hidden, and what came back.">
      <div className="flex flex-col gap-5">
        <Field label="Endpoint">
          <Select value={endpointId} onChange={(e) => setEndpointId(e.target.value)} className="font-mono text-xs">
            {endpoints.map((e) => (
              <option key={e.id} value={e.id}>
                {e.method} {e.path}
                {e.summary ? ` — ${e.summary}` : ''}
              </option>
            ))}
          </Select>
        </Field>
        {endpoint && <EndpointForm key={endpoint.id} it={it} endpoint={endpoint} />}
      </div>
    </Section>
  );
}

function ParamInput({ p, value, onChange }: { p: EndpointParam; value: string; onChange: (v: string) => void }) {
  const placeholder = exampleText(p.example);
  const label = (
    <>
      <span className="font-mono">{p.name}</span>
      {p.required && (
        <span className="ml-1.5 text-xs font-normal text-warn">
          required
        </span>
      )}
    </>
  );
  const hint = [p.description, `${p.type}, ${LOCATION[p.in]}`].filter(Boolean).join(' · ');
  if (p.type === 'boolean') {
    return (
      <Field label={label} hint={hint}>
        <Select value={value} onChange={(e) => onChange(e.target.value)} required={p.required}>
          <option value="">Not set</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </Select>
      </Field>
    );
  }
  if (p.type === 'object' || p.type === 'array') {
    return (
      <Field label={label} hint={hint}>
        <Textarea value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} required={p.required} className="font-mono text-xs" rows={4} />
      </Field>
    );
  }
  return (
    <Field label={label} hint={hint}>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        required={p.required}
        inputMode={p.type === 'number' ? 'decimal' : undefined}
        className="font-mono text-xs"
      />
    </Field>
  );
}

function EndpointForm({ it, endpoint }: { it: Integration; endpoint: Endpoint }) {
  const toast = useToast();
  const [values, setValues] = useState<Record<string, string>>({});
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [result, setResult] = useState<CallResult | null>(null);
  const [savingPerm, setSavingPerm] = useState(false);
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);

  const reads = readsOnly(endpoint);
  const allowWrites = it.permissions.allowWrites;
  const off = !it.enabled || it.status === 'disabled';
  const missing = endpoint.params.filter((p) => p.required && !(values[p.name] ?? '').trim() && !(p.in === 'header' && p.example !== undefined));
  const canSend = !off && missing.length === 0 && (reads || (allowWrites && understood));

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    setFormError('');
    let args: Record<string, unknown>;
    try {
      args = buildArgs(endpoint.params, values);
    } catch (err) {
      setFormError(errorMessage(err));
      return;
    }
    setBusy(true);
    setResult(null);
    const c = new AbortController();
    ctrl.current = c;
    try {
      const r = await callEndpoint(it, endpoint.id, args, { signal: c.signal, confirmedWrite: !reads && understood });
      setResult(r);
      if (!reads) setUnderstood(false);
    } catch (err) {
      if (c.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) setFormError('Stopped. The request may still have reached the service.');
      else setFormError(errorMessage(err, 'The request could not be sent.'));
    } finally {
      ctrl.current = null;
      setBusy(false);
    }
  };

  const toggleWrites = async (next: boolean) => {
    setSavingPerm(true);
    try {
      await setAllowWrites(it.id, next);
    } catch (err) {
      toast.show(errorMessage(err), 'danger');
    } finally {
      setSavingPerm(false);
    }
  };

  return (
    <form onSubmit={send} noValidate className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-soft">
        <EffectTag ep={endpoint} />
        <span>{endpoint.summary || 'No description.'}</span>
      </div>
      {endpoint.responseHint && <p className="-mt-3 text-xs text-ink-soft">Returns: {endpoint.responseHint}</p>}

      {off && (
        <Notice tone="warn" icon={CircleAlert}>
          <p>{it.spec.name} is turned off. Turn it on in the list of integrations to send requests.</p>
        </Notice>
      )}

      {endpoint.params.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {endpoint.params.map((p) => (
            <ParamInput key={`${p.in}:${p.name}`} p={p} value={values[p.name] ?? ''} onChange={(v) => setValues((all) => ({ ...all, [p.name]: v }))} />
          ))}
        </div>
      ) : (
        <p className="text-[13px] text-ink-soft">This endpoint needs no details.</p>
      )}

      {!reads && (
        <Card className="flex flex-col gap-4">
          <Toggle
            checked={allowWrites}
            onChange={toggleWrites}
            disabled={savingPerm}
            label={`Allow changes through ${it.spec.name}`}
            description="When this is off, AutoPilot can only read data from this service. When it is on, requests that create, change, send or delete things are possible, and each one still needs your approval."
          />
          <Checkbox checked={understood} onChange={setUnderstood}>
            I understand this changes or sends data.
          </Checkbox>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" icon={Send} loading={busy} disabled={!canSend}>
          Send request
        </Button>
        {busy && (
          <Button variant="ghost" icon={Square} onClick={() => ctrl.current?.abort()}>
            Stop
          </Button>
        )}
        {!busy && missing.length > 0 && <span className="text-xs text-ink-soft">Fill in: {missing.map((p) => p.name).join(', ')}</span>}
        {!busy && missing.length === 0 && !reads && !allowWrites && <span className="text-xs text-ink-soft">Allow changes above to send this request.</span>}
      </div>

      <div aria-live="polite" className="flex flex-col gap-4">
        {busy && (
          <span className="inline-flex items-center gap-2 text-[13px] text-ink-soft">
            <Spinner /> Waiting for {it.spec.name} to answer
          </span>
        )}
        {formError && <p className="text-[13px] text-danger">{formError}</p>}
        {result && <ResultView r={result} />}
      </div>
    </form>
  );
}

function ResultView({ r }: { r: CallResult }) {
  const body = asText(r.data);
  const sentHeaders = Object.entries(r.requestPreview.headers);
  const gotHeaders = Object.entries(r.headers);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <Badge tone={r.ok ? 'ok' : 'danger'}>{r.ok ? 'Succeeded' : 'Failed'}</Badge>
        {r.status > 0 && <span className="text-ink-soft">HTTP {r.status}</span>}
        {r.latencyMs > 0 && <span className="text-ink-soft tabular-nums">{r.latencyMs} ms</span>}
      </div>
      {r.error && (
        <Notice tone="danger" icon={CircleAlert}>
          <p>{r.error}</p>
        </Notice>
      )}
      <div>
        <h4 className="mb-1.5 text-[13px] font-medium text-ink">What was sent</h4>
        <Pre label="Request that was sent">
          {[
            `${r.requestPreview.method} ${r.requestPreview.url}`.trim(),
            ...sentHeaders.map(([k, v]) => `${k}: ${v}`),
            ...(r.requestPreview.body !== undefined ? ['', r.requestPreview.body] : []),
          ].join('\n')}
        </Pre>
      </div>
      {(body || r.ok) && (
        <div>
          <h4 className="mb-1.5 text-[13px] font-medium text-ink">What came back</h4>
          <Pre label="Response">{body || '(empty response)'}</Pre>
        </div>
      )}
      {gotHeaders.length > 0 && (
        <details className="rounded-md border border-line">
          <summary className="cursor-pointer px-3 py-2 text-[13px] text-ink-soft hover:text-ink">Response headers</summary>
          <div className="border-t border-line p-3">
            <Pre label="Response headers">{gotHeaders.map(([k, v]) => `${k}: ${v}`).join('\n')}</Pre>
          </div>
        </details>
      )}
    </div>
  );
}
