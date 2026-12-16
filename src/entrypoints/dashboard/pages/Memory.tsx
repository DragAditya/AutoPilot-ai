import { useState } from 'react';
import { Brain, CircleAlert, Lock, Plus } from 'lucide-react';
import { reviewQueue } from '@/memory/facts';
import { useAsync } from '@/ui/hooks';
import { Button, EmptyState, Notice, PageHeader, Section, Spinner, Tabs, tabPanelProps } from '@/ui/kit';
import { AddFactDialog } from './memory/AddFactDialog';
import { BrowseSection, browsable, categoryCounts } from './memory/BrowseSection';
import { DataControls } from './memory/DataControls';
import { EntitiesSection } from './memory/EntitiesSection';
import { FactDetail } from './memory/FactDetail';
import { ReviewSection } from './memory/ReviewSection';
import { SearchSection } from './memory/SearchSection';
import { useMemoryData } from './memory/shared';

type View = 'details' | 'things';

export function MemoryPage() {
  const data = useMemoryData();
  const queue = useAsync(() => reviewQueue(), [data.version]);
  const [view, setView] = useState<View>('details');
  const [category, setCategory] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const waiting = queue.data ?? [];
  const hasAnything = data.facts.length > 0 || data.entities.length > 0;
  const browsableCount = data.facts.filter(browsable).length;

  const goToReview = () => {
    setTimeout(() => {
      const el = document.getElementById('memory-review');
      el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 300);
  };

  return (
    <>
      <PageHeader
        title="Memory"
        description="What AutoPilot knows about you, where each detail came from, and what it is waiting for you to check. Everything here is encrypted on this device. Sensitive values are never sent to an AI provider; it sees a placeholder that is filled in here."
        actions={
          !data.locked && (
            <Button variant="primary" icon={Plus} onClick={() => setAdding(true)} disabled={data.loading}>
              Add a detail
            </Button>
          )
        }
      />

      {data.loading ? (
        <div className="py-6 text-ink-soft">
          <Spinner label="Loading your memory" />
        </div>
      ) : data.locked ? (
        <Notice tone="warn" icon={Lock} title="Your vault is locked">
          <p>Unlock it to see and change your memory.</p>
        </Notice>
      ) : data.error ? (
        <Notice tone="danger" icon={CircleAlert} title="Your memory could not be read">
          <p>{data.error}</p>
        </Notice>
      ) : (
        <>
          {!hasAnything ? (
            <EmptyState
              className="mb-10"
              icon={Brain}
              title="Nothing saved yet"
              body="Memory fills up as you use AutoPilot: when you tell it something in the side panel, when you add a document (anything it reads waits here for you to confirm), or when you add a detail yourself."
              action={
                <>
                  <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
                    Add a detail
                  </Button>
                  <a href="#/documents" className="inline-flex h-8 items-center rounded-md border border-line-strong bg-raised px-3 text-[13px] font-medium text-ink hover:bg-line">
                    Add a document
                  </a>
                </>
              }
            />
          ) : (
            <SearchSection version={data.version} onOpenFact={setOpenId} />
          )}

          {queue.error && (
            <Notice tone="danger" icon={CircleAlert} title="The review list could not be loaded" className="mb-6">
              <p>{queue.error}</p>
            </Notice>
          )}
          <ReviewSection queue={waiting} facts={data.facts} entities={data.entities} sources={data.sources} onOpen={setOpenId} />

          {hasAnything && (
            <Section title="What AutoPilot remembers" description="Details in use, by category. Details that belong to something, such as a degree or a job, are grouped under it.">
              <Tabs<View>
                idBase="memory-view"
                label="Memory views"
                value={view}
                onChange={setView}
                items={[
                  { id: 'details', label: 'By category', count: browsableCount },
                  { id: 'things', label: 'Things and links', count: data.entities.length },
                ]}
              />
              <div {...tabPanelProps('memory-view', view)} className="pt-5 focus-visible:outline-offset-4">
                {view === 'details' ? (
                  <BrowseSection facts={data.facts} entities={data.entities} category={category} onCategory={setCategory} onOpen={setOpenId} />
                ) : (
                  <EntitiesSection entities={data.entities} facts={data.facts} version={data.version} />
                )}
              </div>
            </Section>
          )}

          <DataControls facts={data.facts} hasAnything={hasAnything} />
        </>
      )}

      {openId && (
        <FactDetail
          factId={openId}
          facts={data.facts}
          entities={data.entities}
          sources={data.sources}
          version={data.version}
          onClose={() => setOpenId(null)}
          onReplaced={setOpenId}
        />
      )}
      {adding && <AddFactDialog onClose={() => setAdding(false)} onConflict={goToReview} knownCategories={categoryCounts(data.facts).map((c) => c.id)} />}
    </>
  );
}
