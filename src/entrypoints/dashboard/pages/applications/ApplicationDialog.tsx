import { type FormEvent, useMemo, useState } from 'react';
import { APPLICATION_STATUSES, type Application, type ApplicationStatus, applications, saveApplication } from '@/apps/tracker';
import type { DocumentRecord } from '@/documents/model';
import { errorMessage } from '@/ui/format';
import { Button, Dialog, Field, Input, LiveText, Select, Textarea, useToast } from '@/ui/kit';
import { STATUS_LABEL, fromDateInput, toDateInput, webLink } from './shared';

export function ApplicationDialog({ existing, resumes, onClose, onSaved }: { existing?: Application; resumes: DocumentRecord[]; onClose: () => void; onSaved?: (a: Application) => void }) {
  const toast = useToast();
  const [organization, setOrganization] = useState(existing?.organization ?? '');
  const [position, setPosition] = useState(existing?.position ?? '');
  const [status, setStatus] = useState<ApplicationStatus>(existing?.status ?? 'draft');
  const [note, setNote] = useState('');
  const [applied, setApplied] = useState(toDateInput(existing?.appliedAt));
  const [source, setSource] = useState(existing?.source ?? '');
  const [url, setUrl] = useState(existing?.url ?? '');
  const [resumeId, setResumeId] = useState(existing?.resumeDocId ?? '');
  const [interview, setInterview] = useState(existing?.interview ?? '');
  const [followUp, setFollowUp] = useState(toDateInput(existing?.followUpAt));
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  const statusChanged = !existing || existing.status !== status;
  const resumeOptions = useMemo(() => {
    const latest = resumes.filter((d) => d.isLatest || d.id === resumeId);
    return latest.sort((a, b) => b.createdAt - a.createdAt);
  }, [resumes, resumeId]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!organization.trim()) errs.organization = 'Enter the organisation you applied to.';
    if (!position.trim()) errs.position = 'Enter the position.';
    const link = url.trim() ? webLink(url) : null;
    if (url.trim() && !link) errs.url = 'Enter a full web address starting with https:// or http://.';
    if (applied && fromDateInput(applied) === undefined) errs.applied = 'Enter a valid date.';
    if (followUp && fromDateInput(followUp) === undefined) errs.followUp = 'Enter a valid date.';
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    setFailure('');
    try {
      const appliedAt = fromDateInput(applied);
      const followUpAt = fromDateInput(followUp);
      let saved = await saveApplication(
        {
          id: existing?.id,
          organization,
          position,
          status,
          statusSource: statusChanged ? 'user' : existing.statusSource,
          appliedAt,
          source: source.trim() || undefined,
          url: link ?? undefined,
          resumeDocId: resumeId || undefined,
          interview: interview.trim() || undefined,
          followUpAt,
          notes,
          documentIds: existing?.documentIds ?? [],
        },
        statusChanged && note.trim() ? note.trim().slice(0, 500) : undefined,
      );
      // saveApplication keeps old values for empty fields; clear the ones the person emptied.
      if (existing) {
        const cleared: Partial<Application> = {};
        if (!appliedAt && saved.appliedAt) cleared.appliedAt = undefined;
        if (!followUpAt && saved.followUpAt) cleared.followUpAt = undefined;
        if (!link && saved.url) cleared.url = undefined;
        if (!source.trim() && saved.source) cleared.source = undefined;
        if (!resumeId && saved.resumeDocId) cleared.resumeDocId = undefined;
        if (!interview.trim() && saved.interview) cleared.interview = undefined;
        if (Object.keys(cleared).length) saved = await applications.put({ ...saved, ...cleared });
      }
      toast.show(existing ? 'Saved your changes.' : `Added ${saved.position} at ${saved.organization}.`, 'ok');
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setFailure(errorMessage(err, 'The application could not be saved.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      size="lg"
      title={existing ? `Edit ${existing.position} at ${existing.organization}` : 'Add an application'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="application-form" loading={busy}>
            {existing ? 'Save changes' : 'Add application'}
          </Button>
        </>
      }
    >
      <form id="application-form" onSubmit={save} noValidate className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Organisation" error={errors.organization}>
            <Input value={organization} onChange={(e) => setOrganization(e.target.value)} maxLength={200} required />
          </Field>
          <Field label="Position" error={errors.position}>
            <Input value={position} onChange={(e) => setPosition(e.target.value)} maxLength={200} required />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value as ApplicationStatus)}>
              {APPLICATION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Applied on" aside="Optional" error={errors.applied}>
            <Input type="date" value={applied} onChange={(e) => setApplied(e.target.value)} />
          </Field>
        </div>

        {statusChanged && existing && (
          <Field label="Note about this change" aside="Optional" hint="Kept in the status history, for example who told you or what was said.">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </Field>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Where you found it" aside="Optional" hint="For example a job board, a referral or the company site.">
            <Input value={source} onChange={(e) => setSource(e.target.value)} maxLength={200} />
          </Field>
          <Field label="Follow up on" aside="Optional" error={errors.followUp}>
            <Input type="date" value={followUp} onChange={(e) => setFollowUp(e.target.value)} />
          </Field>
        </div>

        <Field label="Link to the job or application" aside="Optional" error={errors.url}>
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" spellCheck={false} inputMode="url" className="font-mono" />
        </Field>

        <Field
          label="Resume used"
          aside="Optional"
          hint={resumeOptions.length ? undefined : 'No resumes yet. Add one in Documents and it will appear here.'}
        >
          <Select value={resumeId} onChange={(e) => setResumeId(e.target.value)} disabled={!resumeOptions.length && !resumeId}>
            <option value="">None</option>
            {resumeOptions.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title || d.name}
              </option>
            ))}
            {resumeId && !resumeOptions.some((d) => d.id === resumeId) && <option value={resumeId}>A document that is no longer in Documents</option>}
          </Select>
        </Field>

        <Field label="Interview details" aside="Optional" hint="Dates, people, format, anything you want to remember.">
          <Textarea value={interview} onChange={(e) => setInterview(e.target.value)} rows={3} maxLength={2000} />
        </Field>

        <Field label="Notes" aside="Optional">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} maxLength={5000} />
        </Field>

        <LiveText tone="danger">{failure}</LiveText>
      </form>
    </Dialog>
  );
}
