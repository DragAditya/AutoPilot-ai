import { PageHeader } from '@/ui/kit';

/** Stand-in for a section whose screens have not been connected in this build. */
export function Placeholder({ title }: { title: string }) {
  return (
    <>
      <PageHeader title={title} />
      <div className="rounded-lg border border-dashed border-line-strong px-5 py-8">
        <p className="text-sm font-semibold text-ink">This section is not connected yet</p>
        <p className="mt-2 max-w-xl text-[13px] leading-[1.55] text-ink-soft">
          {title} is still being wired up in this build, so there is nothing to show or change here yet. Nothing you have saved is missing: this
          page simply does not read your data so far.
        </p>
      </div>
    </>
  );
}
