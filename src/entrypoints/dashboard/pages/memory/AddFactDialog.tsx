import { type FormEvent, useState } from 'react';
import { createSource, proposeFact, upsertEntity } from '@/memory/facts';
import { CATEGORIES, ENTITY_TYPES, type EntityType } from '@/memory/model';
import { errorMessage } from '@/ui/format';
import { Button, Dialog, Field, Input, LiveText, Select, Textarea, Toggle, useToast } from '@/ui/kit';
import { categoryLabel, entityTypeLabel } from './shared';

const OTHER = '__other__';

export function AddFactDialog({ onClose, onConflict, knownCategories }: { onClose: () => void; onConflict: () => void; knownCategories: string[] }) {
  const toast = useToast();
  const customCats = knownCategories.filter((c) => !(CATEGORIES as readonly string[]).includes(c));
  const [category, setCategory] = useState<string>('identity');
  const [customCategory, setCustomCategory] = useState('');
  const [label, setLabel] = useState('');
  const [value, setValue] = useState('');
  const [withEntity, setWithEntity] = useState(false);
  const [entityType, setEntityType] = useState<EntityType>('organization');
  const [entityName, setEntityName] = useState('');
  const [temporary, setTemporary] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cat = category === OTHER ? customCategory.trim().toLowerCase() : category;
    const errs: Record<string, string> = {};
    if (!cat) errs.category = 'Name the category, for example "health" or "travel".';
    else if (cat.length > 64) errs.category = 'Keep the category name under 64 characters.';
    if (!label.trim()) errs.label = 'Say what this is, for example "Passport number" or "Favourite airline".';
    if (!value.trim()) errs.value = 'Enter the value to remember.';
    if (withEntity && !entityName.trim()) errs.entity = 'Enter the name, or switch off "It belongs to something".';
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    setStatus('');
    try {
      const source = await createSource({ kind: 'manual', title: 'Added by you on the Memory page' });
      const entity = withEntity ? await upsertEntity({ type: entityType, name: entityName }, source.id) : undefined;
      const { outcome } = await proposeFact(
        { category: cat, label, value, entityId: entity?.id, permanence: temporary ? 'temporary' : 'stable' },
        'user_stated',
        source.id,
      );
      if (outcome === 'conflict') {
        toast.show(`You already had a different value saved for ${label.trim()}. Both are waiting in "Needs your review" so you can choose.`, 'warn');
        onConflict();
      } else if (outcome === 'merged') {
        toast.show(`${label.trim()} was already saved with that value, so nothing new was added.`);
      } else {
        toast.show(`Saved ${label.trim()}.`, 'ok');
      }
      onClose();
    } catch (err) {
      setStatus(errorMessage(err, 'The detail could not be saved.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title="Add a detail"
      description="Something you want AutoPilot to remember. It is saved encrypted on this device and marked as something you told it."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="add-fact-form" loading={busy}>
            Save detail
          </Button>
        </>
      }
    >
      <form id="add-fact-form" onSubmit={submit} noValidate className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Category" error={category === OTHER ? undefined : errors.category}>
            <Select value={category} onChange={(e) => setCategory(e.target.value)}>
              {[...CATEGORIES, ...customCats].map((c) => (
                <option key={c} value={c}>
                  {categoryLabel(c)}
                </option>
              ))}
              <option value={OTHER}>A new category…</option>
            </Select>
          </Field>
          {category === OTHER && (
            <Field label="New category name" error={errors.category}>
              <Input value={customCategory} onChange={(e) => setCustomCategory(e.target.value)} maxLength={64} placeholder="travel" />
            </Field>
          )}
        </div>
        <Field label="Label" error={errors.label}>
          <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={500} placeholder="Passport number" data-autofocus />
        </Field>
        <Field label="Value" error={errors.value} hint="Identity numbers, salary, bank and health details are marked sensitive automatically, so AI providers only see a placeholder.">
          <Textarea value={value} onChange={(e) => setValue(e.target.value)} rows={2} />
        </Field>

        <Toggle
          checked={withEntity}
          onChange={setWithEntity}
          label="It belongs to something"
          description="For example the grade of a particular degree, or the start date of a particular job."
        />
        {withEntity && (
          <div className="grid gap-4 sm:grid-cols-[180px_1fr]">
            <Field label="Type">
              <Select value={entityType} onChange={(e) => setEntityType(e.target.value as EntityType)}>
                {ENTITY_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {entityTypeLabel(t).charAt(0).toUpperCase() + entityTypeLabel(t).slice(1)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Name" error={errors.entity} hint="If it is already saved under this name, the detail is added to it.">
              <Input value={entityName} onChange={(e) => setEntityName(e.target.value)} maxLength={500} placeholder="Acme Ltd" />
            </Field>
          </div>
        )}

        <Toggle checked={temporary} onChange={setTemporary} label="Temporary" description="For things that will not stay true, such as a current plan. It expires after 30 days." />
        <LiveText tone="danger">{status}</LiveText>
      </form>
    </Dialog>
  );
}
