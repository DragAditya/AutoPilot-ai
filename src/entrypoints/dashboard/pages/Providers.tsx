import { type FormEvent, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CircleAlert, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { inspectUrl, requestHostAccess } from '@/core/net';
import { type Settings, TASK_KINDS, type TaskKind } from '@/core/settings';
import { PRESETS, credentials, providers, refreshModels, removeProvider, revokeProviderKey, saveProvider, testProvider } from '@/ai/registry';
import { type UsageRow, estimateCost, usage, usageToday } from '@/ai/router';
import type { ModelInfo, ProviderConfig, ProviderKind } from '@/ai/types';
import { compactNumber, errorMessage, formatNumber, formatUsd, hostOf, relativeTime, absoluteTime } from '@/ui/format';
import { type SettingsUpdate, useAsync, useSettings, useStoreList, useStoreVersion } from '@/ui/hooks';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  Input,
  LiveText,
  Notice,
  PageHeader,
  PasswordInput,
  Section,
  Select,
  Spinner,
  Toggle,
  cx,
  useToast,
} from '@/ui/kit';

const KIND_LABEL: Record<ProviderKind, string> = { gemini: 'Gemini', openai: 'OpenAI-compatible', anthropic: 'Anthropic' };

const TASK_INFO: Record<TaskKind, { label: string; hint: string }> = {
  chat: { label: 'Chat', hint: 'Talking with you in the side panel' },
  reasoning: { label: 'Reasoning', hint: 'Planning tasks that take several steps' },
  extraction: { label: 'Extraction', hint: 'Pulling details out of pages and documents' },
  classification: { label: 'Classification', hint: 'Sorting and labelling short pieces of text' },
  vision: { label: 'Vision', hint: 'Reading screenshots and images' },
  coding: { label: 'Coding', hint: 'Reading and writing code' },
};

type Editing = { cfg?: ProviderConfig; presetKey?: string } | null;

export function ProvidersPage() {
  const { items, loading, error } = useStoreList(providers);
  const [settings, update] = useSettings();
  const usageVersion = useStoreVersion(usage);
  const today = useAsync(() => usageToday(), [usageVersion]);
  const [editing, setEditing] = useState<Editing>(null);
  const [editKey, setEditKey] = useState(0);

  const list = useMemo(() => {
    const def = settings?.defaultProviderId;
    return [...items].sort((a, b) => (a.id === def ? -1 : b.id === def ? 1 : a.name.localeCompare(b.name)));
  }, [items, settings?.defaultProviderId]);

  const open = (e: Editing) => {
    setEditKey((k) => k + 1);
    setEditing(e);
  };

  return (
    <>
      <PageHeader
        title="Providers"
        description="The AI services AutoPilot can talk to, which one handles each kind of work, and how much it may use per day. API keys are kept encrypted in your vault and are only sent to the address they were saved for."
        actions={
          list.length > 0 && (
            <Button variant="primary" icon={Plus} onClick={() => open({})}>
              Add provider
            </Button>
          )
        }
      />

      <Section title="Your providers">
        {loading ? (
          <div className="py-6 text-ink-soft">
            <Spinner label="Loading providers" />
          </div>
        ) : error ? (
          <Notice tone="danger" icon={CircleAlert} title="Your providers could not be read">
            <p>{error}</p>
          </Notice>
        ) : list.length === 0 ? (
          <EmptyState
            title="No providers yet"
            body="AutoPilot needs at least one AI provider before it can read pages, fill forms or answer questions. Google Gemini is a good first choice: you can get a key from Google AI Studio, and it reads images as well as text."
            action={
              <>
                <Button variant="primary" onClick={() => open({ presetKey: 'gemini' })}>
                  Add Google Gemini
                </Button>
                <Button onClick={() => open({})}>Choose another provider</Button>
              </>
            }
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {list.map((p) => (
              <ProviderRow
                key={p.id}
                cfg={p}
                isDefault={settings?.defaultProviderId === p.id}
                rows={(today.data?.rows ?? []).filter((r) => r.providerId === p.id)}
                onEdit={() => open({ cfg: p })}
                onMakeDefault={() => void update({ defaultProviderId: p.id })}
              />
            ))}
          </ul>
        )}
      </Section>

      {settings && list.length > 0 && <RoutingSection list={list} settings={settings} update={update} />}
      {settings && <LimitsSection list={list} settings={settings} update={update} rows={today.data?.rows ?? []} calls={today.data?.calls ?? 0} tokens={today.data?.tokens ?? 0} />}

      {editing && (
        <ProviderDialog
          key={editKey}
          initial={editing}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

// --- One provider ------------------------------------------------------------------

function ProviderRow({ cfg, isDefault, rows, onEdit, onMakeDefault }: { cfg: ProviderConfig; isDefault: boolean; rows: UsageRow[]; onEdit: () => void; onMakeDefault: () => void }) {
  const toast = useToast();
  const [testing, setTesting] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const calls = rows.reduce((n, r) => n + r.calls, 0);
  const tokens = rows.reduce((n, r) => n + r.input + r.output, 0);
  const failures = rows.reduce((n, r) => n + r.failures, 0);
  const t = cfg.lastTest;

  const test = async () => {
    setTesting(true);
    try {
      const r = await testProvider(cfg.id);
      toast.show(`${cfg.name}: ${r.message}`, r.ok ? 'ok' : 'danger');
    } catch (e) {
      toast.show(errorMessage(e, 'The test could not run.'), 'danger');
    } finally {
      setTesting(false);
    }
  };

  const toggle = async (enabled: boolean) => {
    try {
      await providers.put({ ...cfg, enabled });
    } catch (e) {
      toast.show(errorMessage(e), 'danger');
    }
  };

  return (
    <li>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-ink">{cfg.name}</h3>
              {isDefault && <Badge tone="accent">Default</Badge>}
              {!cfg.enabled && <Badge>Off</Badge>}
            </div>
            <p className="mt-1 text-[13px] text-ink-soft">
              {KIND_LABEL[cfg.kind]} · <span className="font-mono text-xs">{hostOf(cfg.baseUrl)}</span> ·{' '}
              {cfg.model ? <span className="font-mono text-xs text-ink">{cfg.model}</span> : 'no model chosen yet'}
            </p>
          </div>
          <Toggle checked={cfg.enabled} onChange={toggle} ariaLabel={`Use ${cfg.name}`} />
        </div>

        <div className="grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[auto_1fr]">
          <span className="text-ink-soft">Last test</span>
          <span aria-live="polite" className="min-w-0">
            {testing ? (
              <span className="inline-flex items-center gap-2 text-ink-soft">
                <Spinner /> Testing
              </span>
            ) : t ? (
              <span className="flex flex-wrap items-baseline gap-x-2">
                <Badge tone={t.ok ? 'ok' : 'danger'}>{t.ok ? 'Passed' : 'Failed'}</Badge>
                <span className={cx('min-w-0', t.ok ? 'text-ink' : 'text-danger')}>{t.message}</span>
                <time dateTime={new Date(t.at).toISOString()} title={absoluteTime(t.at)} className="text-xs text-ink-soft">
                  {relativeTime(t.at)}
                </time>
              </span>
            ) : (
              <span className="text-ink-soft">Not tested yet</span>
            )}
          </span>
          <span className="text-ink-soft">Used today</span>
          <span>
            {calls === 0 ? (
              <span className="text-ink-soft">No requests yet</span>
            ) : (
              <>
                {formatNumber(calls)} request{calls === 1 ? '' : 's'}, {compactNumber(tokens)} tokens
                {failures > 0 && <span className="text-warn"> · {formatNumber(failures)} failed</span>}
              </>
            )}
          </span>
        </div>

        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          <Button size="sm" icon={RefreshCw} onClick={test} loading={testing}>
            Test connection
          </Button>
          <Button size="sm" icon={Pencil} onClick={onEdit}>
            Edit
          </Button>
          {!isDefault && (
            <Button size="sm" variant="ghost" onClick={onMakeDefault}>
              Make default
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setConfirmRemove(true)} className="ml-auto hover:text-danger">
            Remove
          </Button>
        </div>
      </Card>
      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={`Remove ${cfg.name}?`}
        body={<p>The provider and its saved API key are deleted from this device. Routing rules that used it go back to the default provider.</p>}
        confirmLabel="Remove provider"
        tone="danger"
        onConfirm={async () => {
          await removeProvider(cfg.id);
          toast.show(`Removed ${cfg.name}.`);
        }}
      />
    </li>
  );
}

// --- Add / edit -----------------------------------------------------------------------

const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const FORBIDDEN_HEADERS = /^(authorization|cookie|host|origin|x-api-key|x-goog-api-key|proxy-|sec-)/i;

interface HeaderRow {
  key: string;
  value: string;
}

function ProviderDialog({ initial, onClose }: { initial: NonNullable<Editing>; onClose: () => void }) {
  const toast = useToast();
  const existing = initial.cfg;
  const startPreset = PRESETS.find((p) => p.key === (initial.presetKey ?? 'gemini')) ?? PRESETS[0]!;

  const [presetKey, setPresetKey] = useState(existing ? '' : startPreset.key);
  const [savedId, setSavedId] = useState<string | undefined>(existing?.id);
  const [name, setName] = useState(existing?.name ?? startPreset.name);
  const [kind, setKind] = useState<ProviderKind>(existing?.kind ?? startPreset.kind);
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? startPreset.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [replacingKey, setReplacingKey] = useState(false);
  const [model, setModel] = useState(existing?.model ?? startPreset.model);
  const [models, setModels] = useState<ModelInfo[]>(existing?.models ?? []);
  const [typeModel, setTypeModel] = useState(false);
  const [streaming, setStreaming] = useState(existing?.streaming ?? true);
  const [headers, setHeaders] = useState<HeaderRow[]>(Object.entries(existing?.headers ?? {}).map(([key, value]) => ({ key, value })));
  const [priceIn, setPriceIn] = useState(existing?.pricing ? String(existing.pricing.input) : '');
  const [priceOut, setPriceOut] = useState(existing?.pricing ? String(existing.pricing.output) : '');
  const [localOk, setLocalOk] = useState(!!existing && inspectUrl(existing.baseUrl).loopback === true);
  const [busy, setBusy] = useState<'' | 'save' | 'models' | 'test'>('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<{ tone: 'neutral' | 'ok' | 'danger'; text: string }>({ tone: 'neutral', text: '' });
  const [keyVersion, setKeyVersion] = useState(0);
  const [confirmKeyRemove, setConfirmKeyRemove] = useState(false);

  const hasKey = useAsync(async () => (savedId ? (await credentials.where('ownerId', savedId)).length > 0 : false), [savedId, keyVersion]);
  const keySaved = hasKey.data === true;
  const preset = PRESETS.find((p) => p.key === presetKey);
  const verdict = baseUrl.trim() ? inspectUrl(baseUrl.trim()) : null;
  const loopback = verdict?.ok && verdict.loopback;

  const choosePreset = (key: string) => {
    const p = PRESETS.find((x) => x.key === key);
    if (!p) return;
    const prev = PRESETS.find((x) => x.key === presetKey);
    setPresetKey(key);
    if (!name.trim() || name === prev?.name) setName(p.key === 'custom' ? '' : p.name);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    setModel(p.model);
    setModels([]);
    setLocalOk(false);
    setErrors({});
  };

  /** Validate, ask the browser for access to the origin, then save. Must run inside the click. */
  const save = async (): Promise<ProviderConfig | null> => {
    const errs: Record<string, string> = {};
    if (!name.trim()) errs.name = 'Give the provider a name, for example "Gemini" or "Work OpenAI".';
    const v = inspectUrl(baseUrl.trim());
    if (!baseUrl.trim()) errs.baseUrl = 'Enter the address of the API.';
    else if (!v.ok || !v.url) errs.baseUrl = v.reason ?? 'That address is not allowed.';
    else if (v.loopback && !localOk) errs.local = 'Confirm that this address is a program running on this computer.';
    const cleanHeaders: Record<string, string> = {};
    for (const h of headers) {
      const k = h.key.trim();
      if (!k && !h.value.trim()) continue;
      if (!HEADER_NAME.test(k)) errs.headers = `"${k || '(empty)'}" is not a valid header name. Use letters, numbers and dashes.`;
      else if (FORBIDDEN_HEADERS.test(k)) errs.headers = `${k} cannot be set here. Put the API key in the key field instead.`;
      else cleanHeaders[k] = h.value;
    }
    let pricing: ProviderConfig['pricing'];
    if (priceIn.trim() || priceOut.trim()) {
      const i = Number(priceIn);
      const o = Number(priceOut);
      if (!priceIn.trim() || !priceOut.trim() || !Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) {
        errs.pricing = 'Enter both prices as numbers (0 or more), or leave both empty.';
      } else pricing = { input: i, output: o };
    }
    setErrors(errs);
    if (Object.keys(errs).length || !v.url) return null;

    // First await in the click handler, so the browser still sees the user gesture.
    const granted = await requestHostAccess(v.url.origin);
    if (!granted) {
      setStatus({ tone: 'danger', text: `The browser did not give AutoPilot access to ${v.url.origin}. Without it, AutoPilot cannot reach this provider.` });
      return null;
    }
    const sendKey = !keySaved || replacingKey;
    let cfg = await saveProvider({
      id: savedId,
      name,
      kind,
      baseUrl: baseUrl.trim(),
      model,
      apiKey: sendKey && apiKey.trim() ? apiKey : undefined,
      streaming,
      headers: cleanHeaders,
      pricing,
    });
    if (!pricing && cfg.pricing) cfg = await providers.put({ ...cfg, pricing: undefined });
    setSavedId(cfg.id);
    setApiKey('');
    setReplacingKey(false);
    setKeyVersion((n) => n + 1);
    if (cfg.models.length) setModels(cfg.models);
    return cfg;
  };

  const run = async (what: 'save' | 'models' | 'test', after?: (cfg: ProviderConfig) => Promise<void>) => {
    setBusy(what);
    setStatus({ tone: 'neutral', text: '' });
    try {
      const cfg = await save();
      if (cfg && after) await after(cfg);
      else if (cfg) {
        toast.show(`Saved ${cfg.name}.`, 'ok');
        onClose();
      }
    } catch (e) {
      setStatus({ tone: 'danger', text: errorMessage(e, 'Saving did not work.') });
    } finally {
      setBusy('');
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void run('save');
  };

  const loadModels = () =>
    run('models', async (cfg) => {
      try {
        const list = await refreshModels(cfg.id);
        setModels(list);
        const fresh = await providers.get(cfg.id);
        if (fresh?.model && !model) setModel(fresh.model);
        setTypeModel(false);
        setStatus({ tone: list.length ? 'ok' : 'neutral', text: list.length ? `${cfg.name} offers ${list.length} model${list.length === 1 ? '' : 's'}.` : `${cfg.name} answered but listed no models. Type a model name instead.` });
      } catch (e) {
        setStatus({ tone: 'danger', text: errorMessage(e, 'The model list could not be loaded.') });
      }
    });

  const test = () =>
    run('test', async (cfg) => {
      const r = await testProvider(cfg.id);
      const fresh = await providers.get(cfg.id);
      if (fresh?.model) setModel(fresh.model);
      setStatus({ tone: r.ok ? 'ok' : 'danger', text: r.message });
    });

  const modelOptions = useMemo(() => {
    const ids = models.map((m) => m.id);
    return model && !ids.includes(model) ? [model, ...ids] : ids;
  }, [models, model]);

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      busy={busy !== ''}
      title={existing ? `Edit ${existing.name}` : 'Add a provider'}
      description={existing ? undefined : 'Pick a service to start from. Every field can be changed, and any OpenAI-compatible endpoint works through Custom.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy !== ''}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="provider-form" loading={busy === 'save'} disabled={busy !== '' && busy !== 'save'}>
            Save provider
          </Button>
        </>
      }
    >
      <form id="provider-form" onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        {!existing && (
          <fieldset>
            <legend className="mb-2 text-[13px] font-medium text-ink">Start from</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {PRESETS.map((p, i) => (
                <label
                  key={p.key}
                  className={cx(
                    'flex cursor-pointer flex-col rounded-md border px-3 py-2 text-[13px] transition-colors duration-150 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent motion-reduce:transition-none',
                    presetKey === p.key ? 'border-accent/60 bg-accent/5' : 'border-line hover:border-line-strong',
                  )}
                >
                  <input type="radio" name="preset" value={p.key} checked={presetKey === p.key} onChange={() => choosePreset(p.key)} className="sr-only" />
                  <span className="font-medium text-ink">{p.name}</span>
                  <span className="text-xs text-ink-soft">{i === 0 ? 'Suggested start' : KIND_LABEL[p.kind]}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" error={errors.name}>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </Field>
          <Field label="Protocol" hint="How AutoPilot talks to the endpoint.">
            <Select value={kind} onChange={(e) => setKind(e.target.value as ProviderKind)}>
              <option value="gemini">Gemini</option>
              <option value="openai">OpenAI-compatible</option>
              <option value="anthropic">Anthropic</option>
            </Select>
          </Field>
        </div>

        <Field label="Endpoint address" hint="The base URL of the API. Only https addresses are allowed, except programs on this computer." error={errors.baseUrl}>
          <Input value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setLocalOk(false); }} placeholder="https://api.example.com/v1" spellCheck={false} className="font-mono" inputMode="url" />
        </Field>

        {loopback && (
          <Notice tone="warn" icon={CircleAlert} title="This address is on this computer">
            <p className="mb-2">
              {hostOf(baseUrl)} points at a program running on your own machine, such as Ollama or LM Studio. AutoPilot only talks to local addresses
              you confirm here.
            </p>
            <label className="flex items-start gap-2 text-ink">
              <input type="checkbox" checked={localOk} onChange={(e) => setLocalOk(e.target.checked)} className="mt-[3px] size-3.5 accent-[var(--color-accent)]" />
              <span>Yes, this is an endpoint on this computer and I want AutoPilot to use it.</span>
            </label>
            {errors.local && <p className="mt-1 text-danger">{errors.local}</p>}
          </Notice>
        )}

        <Field label="API key" hint={keySaved && !replacingKey ? undefined : (preset?.keyHint ?? 'Leave empty if the endpoint does not need one.')}>
          {keySaved && !replacingKey ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-line-strong bg-raised px-3 py-1.5">
              <span className="mr-auto text-[13px] text-ink">A key is saved</span>
              <Button size="sm" onClick={() => setReplacingKey(true)}>
                Replace
              </Button>
              <Button size="sm" variant="danger" onClick={() => setConfirmKeyRemove(true)}>
                Remove
              </Button>
            </div>
          ) : (
            <div className="flex gap-2">
              <PasswordInput value={apiKey} onChange={(e) => setApiKey(e.target.value)} className="flex-1" placeholder={keySaved ? 'New key' : ''} />
              {replacingKey && (
                <Button variant="ghost" onClick={() => { setReplacingKey(false); setApiKey(''); }}>
                  Keep saved key
                </Button>
              )}
            </div>
          )}
        </Field>

        <div className="flex flex-col gap-2">
          <Field
            label="Model"
            hint={models.length ? undefined : 'Load the list from the provider, or type the model name yourself. Leave empty and AutoPilot picks one when you test.'}
          >
            {modelOptions.length > 0 && !typeModel ? (
              <Select value={model} onChange={(e) => setModel(e.target.value)} className="font-mono">
                {!model && <option value="">Choose a model</option>}
                {modelOptions.map((id) => (
                  <option key={id} value={id}>
                    {models.find((m) => m.id === id)?.label ?? id}
                  </option>
                ))}
              </Select>
            ) : (
              <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model name" spellCheck={false} className="font-mono" />
            )}
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" icon={RefreshCw} onClick={loadModels} loading={busy === 'models'} disabled={busy !== '' && busy !== 'models'}>
              Save and load models
            </Button>
            {modelOptions.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setTypeModel((t) => !t)}>
                {typeModel ? 'Pick from the list' : 'Type a name instead'}
              </Button>
            )}
          </div>
        </div>

        <Toggle checked={streaming} onChange={setStreaming} label="Stream replies" description="Show text as it arrives instead of waiting for the whole answer. Turn off for endpoints that do not support streaming." />

        <details className="group rounded-md border border-line">
          <summary className="cursor-pointer list-none px-3 py-2 text-[13px] font-medium text-ink-soft hover:text-ink">Advanced: extra headers and pricing</summary>
          <div className="flex flex-col gap-5 border-t border-line px-3 py-4">
            <div>
              <p className="text-[13px] font-medium text-ink">Extra headers</p>
              <p className="mb-2 text-xs leading-5 text-ink-soft">Some gateways need extra headers, such as an organisation ID. Do not put API keys here: headers are not handled as secrets, and keys belong in the key field above.</p>
              <div className="flex flex-col gap-2">
                {headers.map((h, i) => (
                  <div key={i} className="flex gap-2">
                    <Input aria-label={`Header ${i + 1} name`} value={h.key} placeholder="Header-Name" spellCheck={false} className="font-mono"
                      onChange={(e) => setHeaders((all) => all.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
                    <Input aria-label={`Header ${i + 1} value`} value={h.value} placeholder="value" spellCheck={false} className="font-mono"
                      onChange={(e) => setHeaders((all) => all.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
                    <IconButton icon={X} label={`Remove header ${i + 1}`} onClick={() => setHeaders((all) => all.filter((_, j) => j !== i))} />
                  </div>
                ))}
                <Button size="sm" variant="ghost" icon={Plus} className="self-start" onClick={() => setHeaders((all) => [...all, { key: '', value: '' }])}>
                  Add header
                </Button>
                {errors.headers && <p className="text-xs text-danger">{errors.headers}</p>}
              </div>
            </div>
            <div>
              <p className="text-[13px] font-medium text-ink">Price per million tokens (USD)</p>
              <p className="mb-2 text-xs leading-5 text-ink-soft">Optional. Copy these from the provider's pricing page to see cost estimates. AutoPilot does not look prices up.</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Input">
                  <Input type="number" min={0} step="any" inputMode="decimal" value={priceIn} onChange={(e) => setPriceIn(e.target.value)} placeholder="0.00" />
                </Field>
                <Field label="Output">
                  <Input type="number" min={0} step="any" inputMode="decimal" value={priceOut} onChange={(e) => setPriceOut(e.target.value)} placeholder="0.00" />
                </Field>
              </div>
              {errors.pricing && <p className="mt-1 text-xs text-danger">{errors.pricing}</p>}
            </div>
          </div>
        </details>

        <div className="flex flex-col gap-2 border-t border-line pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={test} loading={busy === 'test'} disabled={busy !== '' && busy !== 'test'}>
              Save and test connection
            </Button>
            <span className="text-xs text-ink-soft">Sends one short real request and waits for a reply.</span>
          </div>
          <LiveText tone={status.tone}>{status.text}</LiveText>
        </div>
      </form>

      <ConfirmDialog
        open={confirmKeyRemove}
        onClose={() => setConfirmKeyRemove(false)}
        title="Remove the saved key?"
        body={<p>The key is deleted from this device. {name || 'This provider'} stops working until you enter a key again, unless it does not need one.</p>}
        confirmLabel="Remove key"
        tone="danger"
        onConfirm={async () => {
          if (savedId) await revokeProviderKey(savedId);
          setKeyVersion((n) => n + 1);
          setStatus({ tone: 'neutral', text: 'The saved key was removed.' });
        }}
      />
    </Dialog>
  );
}

// --- Routing ---------------------------------------------------------------------------

function RoutingSection({ list, settings, update }: { list: ProviderConfig[]; settings: Settings; update: SettingsUpdate }) {
  const [announce, setAnnounce] = useState('');
  const listRef = useRef<HTMLOListElement>(null);
  const byId = new Map(list.map((p) => [p.id, p]));
  const ordered = [...settings.fallbackOrder.filter((id) => byId.has(id)), ...list.map((p) => p.id).filter((id) => !settings.fallbackOrder.includes(id))];

  const move = async (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= ordered.length) return;
    const next = [...ordered];
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(target, 0, item);
    await update({ fallbackOrder: next });
    setAnnounce(`${byId.get(item)?.name ?? 'Provider'} moved to position ${target + 1} of ${next.length}.`);
    requestAnimationFrame(() => {
      const root = listRef.current;
      const want = root?.querySelector<HTMLButtonElement>(`[data-move="${item}:${dir}"]:not([disabled])`) ?? root?.querySelector<HTMLButtonElement>(`[data-move="${item}:${-dir}"]`);
      want?.focus();
    });
  };

  return (
    <Section title="Routing" description="Which provider handles each kind of work, and what to try when one fails.">
      <Card className="flex flex-col gap-6">
        <Field label="Default provider" hint="Used for everything that does not have its own rule below.">
          <Select value={settings.defaultProviderId ?? ''} onChange={(e) => void update({ defaultProviderId: e.target.value || undefined })} className="sm:max-w-xs">
            {!settings.defaultProviderId && <option value="">None chosen</option>}
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.enabled ? '' : ' (off)'}
              </option>
            ))}
          </Select>
        </Field>

        <div>
          <p className="text-[13px] font-medium text-ink">Fallback order</p>
          <p className="mb-2 text-xs leading-5 text-ink-soft">
            If the chosen provider fails before it starts answering, AutoPilot tries these in order. Providers that are switched off are skipped.
          </p>
          <ol ref={listRef} className="flex flex-col divide-y divide-line rounded-md border border-line">
            {ordered.map((id, i) => {
              const p = byId.get(id);
              if (!p) return null;
              return (
                <li key={id} className="flex items-center gap-3 px-3 py-1.5 text-[13px]">
                  <span className="w-5 text-right text-xs text-ink-soft tabular-nums">{i + 1}</span>
                  <span className={cx('flex-1 truncate', !p.enabled && 'text-ink-soft')}>
                    {p.name}
                    {!p.enabled && ' (off)'}
                  </span>
                  <IconButton size="sm" icon={ArrowUp} label={`Move ${p.name} up`} data-move={`${id}:-1`} disabled={i === 0} onClick={() => void move(i, -1)} />
                  <IconButton size="sm" icon={ArrowDown} label={`Move ${p.name} down`} data-move={`${id}:1`} disabled={i === ordered.length - 1} onClick={() => void move(i, 1)} />
                </li>
              );
            })}
          </ol>
          <LiveText className="sr-only">{announce}</LiveText>
        </div>

        <div>
          <p className="text-[13px] font-medium text-ink">Per-task models</p>
          <p className="mb-2 text-xs leading-5 text-ink-soft">Send a kind of work to a specific provider and model, for example a cheaper model for sorting text.</p>
          <div className="flex flex-col divide-y divide-line rounded-md border border-line">
            {TASK_KINDS.map((k) => (
              <TaskRouteRow key={k} kind={k} list={list} settings={settings} update={update} />
            ))}
          </div>
        </div>

        <Field
          label="Cost preference"
          hint="Today this changes one thing: with Cheapest, providers that are not in your fallback order are tried lowest output price first, using the prices you entered."
        >
          <Select value={settings.costPreference} onChange={(e) => void update({ costPreference: e.target.value as Settings['costPreference'] })} className="sm:max-w-xs">
            <option value="cheapest">Cheapest</option>
            <option value="balanced">Balanced</option>
            <option value="best">Best</option>
          </Select>
        </Field>
      </Card>
    </Section>
  );
}

function TaskRouteRow({ kind, list, settings, update }: { kind: TaskKind; list: ProviderConfig[]; settings: Settings; update: SettingsUpdate }) {
  const route = settings.routes[kind];
  const provider = route ? list.find((p) => p.id === route.providerId) : undefined;
  const [draft, setDraft] = useState(route?.model ?? '');
  const info = TASK_INFO[kind];
  const modelIds = provider?.models.map((m) => m.id) ?? [];
  const setRoute = (next: { providerId: string; model: string } | undefined) =>
    void update((s) => {
      const routes = { ...s.routes };
      if (next) routes[kind] = next;
      else delete routes[kind];
      return { routes };
    });

  return (
    <div className="grid items-center gap-2 px-3 py-2.5 text-[13px] sm:grid-cols-[minmax(0,1fr)_180px_200px]">
      <div className="min-w-0">
        <p className="font-medium text-ink">{info.label}</p>
        <p className="text-xs text-ink-soft">{info.hint}</p>
      </div>
      <Select
        aria-label={`Provider for ${info.label}`}
        value={provider?.id ?? ''}
        onChange={(e) => {
          const id = e.target.value;
          setDraft('');
          setRoute(id ? { providerId: id, model: '' } : undefined);
        }}
      >
        <option value="">Use default</option>
        {list.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Select>
      {provider ? (
        modelIds.length ? (
          <Select aria-label={`Model for ${info.label}`} value={route?.model ?? ''} onChange={(e) => setRoute({ providerId: provider.id, model: e.target.value })} className="font-mono">
            <option value="">{provider.model ? `Provider default (${provider.model})` : 'Provider default'}</option>
            {[...(route?.model && !modelIds.includes(route.model) ? [route.model] : []), ...modelIds].map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </Select>
        ) : (
          <Input
            aria-label={`Model for ${info.label}`}
            value={draft}
            placeholder={provider.model || 'Model name'}
            spellCheck={false}
            className="font-mono"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => draft.trim() !== (route?.model ?? '') && setRoute({ providerId: provider.id, model: draft.trim() })}
          />
        )
      ) : (
        <span className="text-xs text-ink-soft">Default provider and model</span>
      )}
    </div>
  );
}

// --- Limits ------------------------------------------------------------------------------

function LimitsSection({ list, settings, update, rows, calls, tokens }: { list: ProviderConfig[]; settings: Settings; update: SettingsUpdate; rows: UsageRow[]; calls: number; tokens: number }) {
  const toast = useToast();
  const [form, setForm] = useState({
    callsPerDay: String(settings.limits.callsPerDay),
    tokensPerDay: String(settings.limits.tokensPerDay),
    stepsPerTask: String(settings.limits.stepsPerTask),
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const cost = estimateCost(rows, list);
  const unpriced = [...new Set(rows.filter((r) => r.calls > 0 && !list.find((p) => p.id === r.providerId)?.pricing).map((r) => list.find((p) => p.id === r.providerId)?.name ?? 'A removed provider'))];

  const dirty =
    form.callsPerDay !== String(settings.limits.callsPerDay) ||
    form.tokensPerDay !== String(settings.limits.tokensPerDay) ||
    form.stepsPerTask !== String(settings.limits.stepsPerTask);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    const c = Number(form.callsPerDay);
    const t = Number(form.tokensPerDay);
    const s = Number(form.stepsPerTask);
    if (!Number.isInteger(c) || c < 1 || c > 100000) errs.callsPerDay = 'A whole number from 1 to 100,000.';
    if (!Number.isInteger(t) || t < 1000) errs.tokensPerDay = 'A whole number, at least 1,000.';
    if (!Number.isInteger(s) || s < 1 || s > 200) errs.stepsPerTask = 'A whole number from 1 to 200.';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      await update({ limits: { callsPerDay: c, tokensPerDay: t, stepsPerTask: s } });
      toast.show('Limits saved.', 'ok');
    } catch (err) {
      toast.show(errorMessage(err), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Limits" description="Hard ceilings across all providers. When one is reached, AutoPilot stops making AI requests until the next day. Counts reset at midnight UTC.">
      <Card className="flex flex-col gap-6">
        <div className="grid gap-4 sm:grid-cols-3">
          <Meter label="Requests today" used={calls} limit={settings.limits.callsPerDay} format={formatNumber} />
          <Meter label="Tokens today" used={tokens} limit={settings.limits.tokensPerDay} format={compactNumber} />
          <div>
            <p className="text-xs text-ink-soft">Estimated cost today</p>
            {cost === null ? (
              <p className="mt-1 text-[13px] text-ink-soft">{calls === 0 ? 'Nothing used yet.' : 'Not enough pricing info. Add prices to your providers to see an estimate.'}</p>
            ) : (
              <>
                <p className="mt-1 text-sm font-semibold text-ink tabular-nums">{formatUsd(cost)}</p>
                {unpriced.length > 0 && <p className="text-xs text-ink-soft">Leaves out {unpriced.join(', ')}, which {unpriced.length === 1 ? 'has' : 'have'} no price set.</p>}
              </>
            )}
          </div>
        </div>

        <form onSubmit={save} noValidate className="flex flex-col gap-4 border-t border-line pt-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Requests per day" error={errors.callsPerDay}>
              <Input type="number" min={1} max={100000} step={1} value={form.callsPerDay} onChange={(e) => setForm({ ...form, callsPerDay: e.target.value })} />
            </Field>
            <Field label="Tokens per day" error={errors.tokensPerDay}>
              <Input type="number" min={1000} step={1000} value={form.tokensPerDay} onChange={(e) => setForm({ ...form, tokensPerDay: e.target.value })} />
            </Field>
            <Field label="Steps per task" hint="After this many steps a task stops and asks you." error={errors.stepsPerTask}>
              <Input type="number" min={1} max={200} step={1} value={form.stepsPerTask} onChange={(e) => setForm({ ...form, stepsPerTask: e.target.value })} />
            </Field>
          </div>
          <div>
            <Button type="submit" variant="primary" loading={busy} disabled={!dirty}>
              Save limits
            </Button>
          </div>
        </form>
      </Card>
    </Section>
  );
}

function Meter({ label, used, limit, format }: { label: string; used: number; limit: number; format: (n: number) => string }) {
  const pct = Math.min(100, limit > 0 ? (used / limit) * 100 : 0);
  return (
    <div>
      <p className="text-xs text-ink-soft">{label}</p>
      <p className="mt-1 text-sm text-ink tabular-nums">
        <span className="font-semibold">{format(used)}</span> <span className="text-ink-soft">of {format(limit)}</span>
      </p>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-raised" aria-hidden="true">
        <div className={cx('h-full rounded-full', pct >= 90 ? 'bg-danger' : pct >= 70 ? 'bg-warn' : 'bg-accent')} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
