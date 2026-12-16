import { useState } from 'react';
import { ExternalLink, Pencil, Trash2 } from 'lucide-react';
import { type Application, applications } from '@/apps/tracker';
import type { DocumentRecord } from '@/documents/model';
import { absoluteTime, shortDate } from '@/ui/format';
import { Badge, Button, ConfirmDialog, Dialog, ICON, KeyValue, useToast } from '@/ui/kit';
import { FollowUp, SOURCE_TEXT, STATUS_LABEL, webLink } from './shared';

export function ApplicationDetail({ app, docs, onClose, onEdit }: { app: Application; docs: DocumentRecord[]; onClose: () => void; onEdit: () => void }) {
  const toast = useToast();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const link = webLink(app.url);
  const docIds = [...new Set([...(app.resumeDocId ? [app.resumeDocId] : []), ...app.documentIds])];
  const history = [...app.history].reverse();

  return (
    <>
      <Dialog
        open={!confirmDelete}
        onClose={onClose}
        size="lg"
        title={`${app.position} at ${app.organization}`}
        description={`Added ${shortDate(app.createdAt)} · last changed ${shortDate(app.updatedAt)}`}
        footer={
          <>
            <Button variant="danger" icon={Trash2} onClick={() => setConfirmDelete(true)} className="mr-auto">
              Delete
            </Button>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            <Button variant="primary" icon={Pencil} onClick={onEdit}>
              Edit
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-6">
          <KeyValue
            items={[
              {
                label: 'Status',
                value: (
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge tone="accent">{STATUS_LABEL[app.status]}</Badge>
                    <span className="text-xs text-ink-soft">{SOURCE_TEXT[app.statusSource]}</span>
                  </span>
                ),
              },
              { label: 'Applied on', value: app.appliedAt ? shortDate(app.appliedAt) : <span className="text-ink-soft">Not recorded</span> },
              { label: 'Follow up on', value: <FollowUp a={app} /> },
              ...(app.source ? [{ label: 'Where you found it', value: app.source }] : []),
              ...(app.url
                ? [
                    {
                      label: 'Link',
                      value: (
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs break-all">{app.url}</span>
                          {link && (
                            <a
                              href={link}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-raised px-2.5 text-[13px] font-medium text-ink hover:bg-line"
                            >
                              <ExternalLink {...ICON} aria-hidden="true" />
                              Open
                            </a>
                          )}
                        </span>
                      ),
                    },
                  ]
                : []),
            ]}
          />

          {app.interview && (
            <section>
              <h3 className="mb-1.5 text-[13px] font-medium text-ink">Interview details</h3>
              <p className="text-[13px] leading-[1.55] whitespace-pre-wrap text-ink-soft">{app.interview}</p>
            </section>
          )}

          <section>
            <h3 className="mb-1.5 text-[13px] font-medium text-ink">Documents used</h3>
            {docIds.length === 0 ? (
              <p className="text-[13px] text-ink-soft">None recorded.</p>
            ) : (
              <ul className="flex flex-col gap-1 text-[13px]">
                {docIds.map((id) => {
                  const d = docs.find((x) => x.id === id);
                  return (
                    <li key={id} className="flex flex-wrap items-center gap-2">
                      <span className={d ? 'text-ink' : 'text-ink-soft'}>{d ? d.title || d.name : 'A document that is no longer in Documents'}</span>
                      {id === app.resumeDocId && <Badge>Resume</Badge>}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section>
            <h3 className="mb-1.5 text-[13px] font-medium text-ink">Notes</h3>
            {app.notes.trim() ? (
              <p className="text-[13px] leading-[1.55] whitespace-pre-wrap text-ink-soft">{app.notes}</p>
            ) : (
              <p className="text-[13px] text-ink-soft">No notes.</p>
            )}
          </section>

          <section>
            <h3 className="mb-2 text-[13px] font-medium text-ink">Status history</h3>
            {history.length === 0 ? (
              <p className="text-[13px] text-ink-soft">No changes recorded.</p>
            ) : (
              <ol className="relative flex flex-col gap-4 border-l border-line pl-4">
                {history.map((h, i) => (
                  <li key={`${h.at}-${i}`} className="relative">
                    <span aria-hidden="true" className="absolute top-1.5 -left-[21px] size-2 rounded-full border border-line-strong bg-surface" />
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="text-[13px] font-medium text-ink">{STATUS_LABEL[h.status]}</span>
                      <time dateTime={new Date(h.at).toISOString()} className="text-xs text-ink-soft">
                        {absoluteTime(h.at)}
                      </time>
                    </div>
                    {h.note && <p className="mt-0.5 text-[13px] leading-[1.55] text-ink-soft">{h.note}</p>}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      </Dialog>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this application?"
        body={
          <p>
            {app.position} at {app.organization} and its status history are deleted from this device. Documents you linked stay in Documents. This cannot be undone.
          </p>
        }
        confirmLabel="Delete application"
        tone="danger"
        onConfirm={async () => {
          await applications.remove(app.id);
          toast.show('Deleted the application.');
          onClose();
        }}
      />
    </>
  );
}
