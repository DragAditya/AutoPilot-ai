import { useRef, useState } from 'react';
import { Download, Trash2, Upload } from 'lucide-react';
import { forgetCategory, forgetEverything } from '@/memory/facts';
import type { Fact } from '@/memory/model';
import { exportMemory, importMemory } from '@/memory/portability';
import { errorMessage, plural } from '@/ui/format';
import { Button, Card, ConfirmDialog, Field, LiveText, Section, Select, useToast } from '@/ui/kit';
import { categoryLabel, downloadText } from './shared';

export function DataControls({ facts, hasAnything }: { facts: Fact[]; hasAnything: boolean }) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [confirmExport, setConfirmExport] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<{ tone: 'neutral' | 'ok' | 'danger'; text: string }>({ tone: 'neutral', text: '' });
  const [category, setCategory] = useState('');
  const [confirmCategory, setConfirmCategory] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);

  const counts = new Map<string, number>();
  for (const f of facts) counts.set(f.category, (counts.get(f.category) ?? 0) + 1);
  const cats = [...counts.keys()].sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b)));
  const chosen = cats.includes(category) ? category : (cats[0] ?? '');

  const onImport = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    setImportStatus({ tone: 'neutral', text: `Importing ${file.name}…` });
    try {
      const text = await file.text();
      const { imported, skipped } = await importMemory(text);
      setImportStatus({
        tone: 'ok',
        text: `Imported ${plural(imported, 'item')}, skipped ${plural(skipped, 'item')} (already saved, old history, or not readable). Imported details wait in "Needs your review" before AutoPilot uses them.`,
      });
    } catch (e) {
      setImportStatus({ tone: 'danger', text: errorMessage(e, 'The import did not work.') });
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <Section title="Your data" description="Take a copy of everything AutoPilot remembers, bring a copy back, or delete it.">
      <Card className="flex flex-col divide-y divide-line p-0">
        <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4">
          <div className="min-w-0 max-w-xl">
            <p className="text-[13px] font-medium text-ink">Export my data</p>
            <p className="mt-0.5 text-xs leading-5 text-ink-soft">
              Downloads one JSON file with every detail, thing, link and source, including history. The file is not encrypted: anyone who opens it can read
              everything in it, sensitive details included.
            </p>
          </div>
          <Button icon={Download} onClick={() => setConfirmExport(true)} disabled={!hasAnything}>
            Export
          </Button>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4">
          <div className="min-w-0 max-w-xl">
            <p className="text-[13px] font-medium text-ink">Import</p>
            <p className="mt-0.5 text-xs leading-5 text-ink-soft">
              Reads a file made by Export. Nothing in it is trusted: details already saved are skipped, and new ones wait for your review.
            </p>
            <LiveText tone={importStatus.tone} className="mt-1">
              {importStatus.text}
            </LiveText>
          </div>
          <input ref={fileRef} type="file" accept=".json,application/json" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => void onImport(e.target.files?.[0])} />
          <Button icon={Upload} loading={importing} onClick={() => fileRef.current?.click()}>
            Import a file
          </Button>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-4 px-4 py-4">
          <div className="min-w-0 max-w-xl flex-1">
            <p className="text-[13px] font-medium text-ink">Delete a category</p>
            <p className="mt-0.5 mb-2 text-xs leading-5 text-ink-soft">Deletes every detail in one category, including history and anything waiting for review.</p>
            {cats.length ? (
              <Field label="Category" hideLabel>
                <Select value={chosen} onChange={(e) => setCategory(e.target.value)} className="sm:max-w-xs">
                  {cats.map((c) => (
                    <option key={c} value={c}>
                      {categoryLabel(c)} ({counts.get(c)})
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <p className="text-xs text-ink-soft">No categories to delete.</p>
            )}
          </div>
          <Button variant="danger" icon={Trash2} disabled={!chosen} onClick={() => setConfirmCategory(true)}>
            Delete category
          </Button>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4">
          <div className="min-w-0 max-w-xl">
            <p className="text-[13px] font-medium text-ink">Delete everything in memory</p>
            <p className="mt-0.5 text-xs leading-5 text-ink-soft">
              Deletes all details, things, links, sources, events and learned instructions. Your documents stay on the Documents page.
            </p>
          </div>
          <Button variant="danger" icon={Trash2} disabled={!hasAnything} onClick={() => setConfirmAll(true)}>
            Delete everything
          </Button>
        </div>
      </Card>

      <ConfirmDialog
        open={confirmExport}
        onClose={() => setConfirmExport(false)}
        title="Export your memory?"
        confirmLabel="Download file"
        body={
          <p>
            The file is <strong className="text-ink">not encrypted</strong>. It contains everything AutoPilot remembers, including sensitive values such as
            identity numbers. Keep it somewhere safe and delete it when you no longer need it.
          </p>
        }
        onConfirm={async () => {
          const json = await exportMemory();
          downloadText(`autopilot-memory-${new Date().toISOString().slice(0, 10)}.json`, json);
          toast.show('Export downloaded. Remember that the file is not encrypted.');
        }}
      />
      <ConfirmDialog
        open={confirmCategory}
        onClose={() => setConfirmCategory(false)}
        title={`Delete everything in ${categoryLabel(chosen)}?`}
        tone="danger"
        confirmLabel="Delete category"
        requireText={chosen}
        body={<p>{plural(counts.get(chosen) ?? 0, 'row')} will be deleted from this device, including history. This cannot be undone.</p>}
        onConfirm={async () => {
          const n = await forgetCategory(chosen);
          toast.show(`Deleted ${plural(n, 'row')} from ${categoryLabel(chosen)}.`);
        }}
      />
      <ConfirmDialog
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        title="Delete everything in memory?"
        tone="danger"
        confirmLabel="Delete everything"
        requireText="delete everything"
        body={<p>Every detail, thing, link, source, event and learned instruction is deleted from this device. This cannot be undone. Export first if you want a copy.</p>}
        onConfirm={async () => {
          await forgetEverything();
          toast.show('Memory is now empty.');
        }}
      />
    </Section>
  );
}
