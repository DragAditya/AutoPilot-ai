import { useState } from 'react';
import { CircleAlert, FileText, Lock } from 'lucide-react';
import { providers } from '@/ai/registry';
import { VaultLockedError } from '@/core/vault';
import { listDocuments } from '@/documents/library';
import { documents } from '@/documents/model';
import { useAsync, useStoreList, useStoreVersion, useVaultStatus } from '@/ui/hooks';
import { EmptyState, Notice, PageHeader, Section, Spinner, Toggle } from '@/ui/kit';
import { DocumentList } from './documents/DocumentList';
import { JobFitPanel } from './documents/JobFitPanel';
import { UploadPanel } from './documents/UploadPanel';

export function DocumentsPage() {
  const vault = useVaultStatus();
  const providerList = useStoreList(providers);
  const version = useStoreVersion(documents);
  const all = useAsync(async () => {
    try {
      return { docs: await listDocuments({ includeOlderVersions: true }), locked: false };
    } catch (e) {
      if (e instanceof VaultLockedError) return { docs: [], locked: true };
      throw e;
    }
  }, [version]);
  const [showOlder, setShowOlder] = useState(false);

  const hasProvider = providerList.items.some((p) => p.enabled && p.model);
  const allDocs = all.data?.docs ?? [];
  const shown = allDocs.filter((d) => showOlder || d.isLatest);
  const olderCount = allDocs.length - allDocs.filter((d) => d.isLatest).length;
  const resumes = allDocs.filter((d) => d.kind === 'resume' && d.isLatest);
  const locked = vault === 'locked' || all.data?.locked === true;

  return (
    <>
      <PageHeader
        title="Documents"
        description="Résumés, certificates, transcripts and other files you want AutoPilot to know about. Originals are stored encrypted on this device. To understand a document, AutoPilot sends its text (or the image) to the AI provider you set up; details it finds wait in Memory for you to confirm."
      />

      {locked ? (
        <Notice tone="warn" icon={Lock} title="Your vault is locked">
          <p>Unlock it to see and add documents.</p>
        </Notice>
      ) : (
        <>
          <Section title="Add documents">
            {!providerList.loading && !hasProvider && (
              <Notice tone="warn" icon={CircleAlert} title="No AI provider is set up" className="mb-3">
                <p>
                  Documents you add now are stored encrypted and can be searched, but they are not understood yet: no details are taken from them until you{' '}
                  <a href="#/providers" className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                    add a provider
                  </a>
                  .
                </p>
              </Notice>
            )}
            <UploadPanel />
          </Section>

          <Section
            title="Your documents"
            action={
              olderCount > 0 && <Toggle size="sm" checked={showOlder} onChange={setShowOlder} label={`Show older versions (${olderCount})`} />
            }
          >
            {all.loading && !all.data ? (
              <div className="py-6 text-ink-soft">
                <Spinner label="Loading documents" />
              </div>
            ) : all.error ? (
              <Notice tone="danger" icon={CircleAlert} title="Your documents could not be read">
                <p>{all.error}</p>
              </Notice>
            ) : shown.length === 0 ? (
              <EmptyState
                icon={FileText}
                title="No documents yet"
                body="Add your résumé first: AutoPilot uses it to fill job applications and to check how well you fit a job. Certificates and transcripts help with admission and registration forms."
              />
            ) : (
              <DocumentList docs={shown} allDocs={allDocs} showOlder={showOlder} />
            )}
          </Section>

          <Section title="Job fit" description="Paste a job description to see which of your skills it asks for, what is missing, and which résumé fits best. It only uses what is in your résumé and memory.">
            <JobFitPanel resumes={resumes} hasProvider={hasProvider} />
          </Section>
        </>
      )}
    </>
  );
}
