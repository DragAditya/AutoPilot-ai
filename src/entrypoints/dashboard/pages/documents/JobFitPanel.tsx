import { type FormEvent, useRef, useState } from 'react';
import type { DocumentRecord } from '@/documents/model';
import { type JobFit, type RankedResume, analyseJobFit, chooseResume } from '@/documents/resume';
import { errorMessage } from '@/ui/format';
import { Badge, Button, Card, Field, LiveText, Notice, Select, Textarea } from '@/ui/kit';
import { displayName } from './shared';

export function JobFitPanel({ resumes, hasProvider }: { resumes: DocumentRecord[]; hasProvider: boolean }) {
  const [jd, setJd] = useState('');
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ fit: JobFit; ranked: RankedResume[] } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const disabled = resumes.length === 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!jd.trim()) {
      setError('Paste the job description first.');
      return;
    }
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    setError('');
    setResult(null);
    setStatus('Comparing the job with your résumé…');
    try {
      const ranked = await chooseResume(jd);
      const fit = await analyseJobFit(jd, choice || undefined, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      setResult({ fit, ranked });
      setStatus('Comparison ready.');
    } catch (err) {
      if (ctrl.signal.aborted) setStatus('Stopped.');
      else {
        setStatus('');
        setError(errorMessage(err, 'The comparison did not work.'));
      }
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };

  const recommended = result ? resumes.find((r) => r.id === result.fit.recommendedResumeId) ?? result.ranked.find((r) => r.doc.id === result.fit.recommendedResumeId)?.doc : undefined;
  const total = result ? result.fit.matchedSkills.length + result.fit.missingSkills.length : 0;

  return (
    <Card className="flex flex-col gap-4">
      {disabled ? (
        <Notice title="Add a résumé first">
          <p>
            This compares a job description with your résumé, so it needs one. Add your résumé above; once it is listed as a résumé, you can paste a job
            description here.
          </p>
        </Notice>
      ) : (
        !hasProvider && (
          <Notice tone="warn" title="Only the skill comparison will work">
            <p>No AI provider is set up, so the written analysis and suggestions cannot be produced. Add one on the Providers page.</p>
          </Notice>
        )
      )}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Job description" hint="Paste the whole advert. It is compared with your résumé and saved details; with a provider set up, both are sent to it to write the analysis.">
          <Textarea value={jd} onChange={(e) => setJd(e.target.value)} rows={8} disabled={disabled || busy} maxLength={30_000} />
        </Field>
        {resumes.length > 1 && (
          <Field label="Résumé to use">
            <Select value={choice} onChange={(e) => setChoice(e.target.value)} disabled={busy} className="sm:max-w-sm">
              <option value="">Let AutoPilot pick the best match</option>
              {resumes.map((r) => (
                <option key={r.id} value={r.id}>
                  {displayName(r)}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" loading={busy} disabled={disabled || !jd.trim()}>
            Check my fit
          </Button>
          {busy && (
            <Button variant="ghost" onClick={() => abort.current?.abort()}>
              Stop
            </Button>
          )}
        </div>
        <LiveText>{status}</LiveText>
        <LiveText tone="danger">{error}</LiveText>
      </form>

      {result && (
        <div className="flex flex-col gap-5 border-t border-line pt-4 text-[13px]">
          <p className="rounded-md border border-line bg-raised px-3 py-2.5 leading-5 text-ink-soft">{result.fit.caveat}</p>

          <div>
            <h3 className="mb-1.5 text-[13px] font-semibold text-ink">Recommended résumé</h3>
            {recommended ? (
              <p className="text-ink">
                {displayName(recommended)}
                {choice ? <span className="text-ink-soft"> (you chose this one)</span> : null}
              </p>
            ) : (
              <p className="text-ink-soft">No résumé was used; the comparison is based on your saved details.</p>
            )}
            {!choice && result.ranked.length > 1 && (
              <ol className="mt-1.5 flex flex-col gap-0.5 text-xs text-ink-soft">
                {result.ranked.map((r, i) => (
                  <li key={r.doc.id}>
                    {i + 1}. {displayName(r.doc)}: matches {r.matchedSkills.length} of the skills the job names
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="grid gap-5 sm:grid-cols-2">
            <SkillList title="Skills you have" skills={result.fit.matchedSkills} tone="ok" empty={total ? 'None of the skills the job names were found.' : 'The job does not name skills AutoPilot recognises.'} />
            <SkillList title="Skills the job asks for that you do not show" skills={result.fit.missingSkills} tone="warn" empty="None." />
          </div>

          <TextList title="Relevant experience" lines={result.fit.relevantExperience} empty={hasProvider ? 'Nothing specific was picked out.' : 'Needs an AI provider.'} />
          {result.fit.relevantProjects.length > 0 && <TextList title="Relevant projects" lines={result.fit.relevantProjects} empty="" />}
          <TextList title="Gaps" lines={result.fit.gaps} empty="No gaps found." />
          <TextList title="Suggestions" lines={result.fit.suggestions} empty={hasProvider ? 'No suggestions.' : 'Needs an AI provider.'} />
        </div>
      )}
    </Card>
  );
}

function SkillList({ title, skills, tone, empty }: { title: string; skills: string[]; tone: 'ok' | 'warn'; empty: string }) {
  return (
    <div>
      <h3 className="mb-1.5 text-[13px] font-semibold text-ink">{title}</h3>
      {skills.length ? (
        <ul className="flex flex-wrap gap-1">
          {skills.map((s) => (
            <li key={s}>
              <Badge tone={tone}>{s}</Badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-ink-soft">{empty}</p>
      )}
    </div>
  );
}

function TextList({ title, lines, empty }: { title: string; lines: string[]; empty: string }) {
  return (
    <div>
      <h3 className="mb-1.5 text-[13px] font-semibold text-ink">{title}</h3>
      {lines.length ? (
        <ul className="flex list-disc flex-col gap-1 pl-5 text-ink marker:text-ink-faint">
          {lines.map((l, i) => (
            <li key={i} className="break-words">
              {l}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-ink-soft">{empty}</p>
      )}
    </div>
  );
}
