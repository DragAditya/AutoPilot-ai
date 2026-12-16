import { type ComponentType, useEffect, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Activity, Brain, Briefcase, Cpu, FileText, ListChecks, Lock, Menu, Plug, Settings as SettingsIcon, Shield, Workflow, X } from 'lucide-react';
import { lock } from '@/core/vault';
import { Gate } from '@/ui/Gate';
import { useVaultStatus } from '@/ui/hooks';
import { ICON, ToastProvider, cx } from '@/ui/kit';
import { ActivityPage } from './pages/Activity';
import { ApplicationsPage } from './pages/Applications';
import { AutomationsPage } from './pages/Automations';
import { DocumentsPage } from './pages/Documents';
import { IntegrationsPage } from './pages/Integrations';
import { MemoryPage } from './pages/Memory';
import { TasksPage } from './pages/Tasks';
import { ProvidersPage } from './pages/Providers';
import { SecurityPage } from './pages/Security';
import { SettingsPage } from './pages/Settings';

export interface PageDef {
  /** Also the hash route: #/<id>. */
  id: string;
  label: string;
  icon: LucideIcon;
  group: 'Workspace' | 'Connections' | 'System';
  component: ComponentType;
}

/**
 * Every dashboard page. To connect a section, replace its `component` with
 * the real page; nothing else needs to change.
 */
export const PAGES: PageDef[] = [
  { id: 'memory', label: 'Memory', icon: Brain, group: 'Workspace', component: MemoryPage },
  { id: 'documents', label: 'Documents', icon: FileText, group: 'Workspace', component: DocumentsPage },
  { id: 'applications', label: 'Applications', icon: Briefcase, group: 'Workspace', component: ApplicationsPage },
  { id: 'workflows', label: 'Automations', icon: Workflow, group: 'Workspace', component: AutomationsPage },
  { id: 'tasks', label: 'Agent tasks', icon: ListChecks, group: 'Workspace', component: TasksPage },
  { id: 'integrations', label: 'Integrations', icon: Plug, group: 'Connections', component: IntegrationsPage },
  { id: 'providers', label: 'Providers', icon: Cpu, group: 'Connections', component: ProvidersPage },
  { id: 'activity', label: 'Activity', icon: Activity, group: 'System', component: ActivityPage },
  { id: 'security', label: 'Security', icon: Shield, group: 'System', component: SecurityPage },
  { id: 'settings', label: 'Settings', icon: SettingsIcon, group: 'System', component: SettingsPage },
];

const GROUPS: PageDef['group'][] = ['Workspace', 'Connections', 'System'];
const DEFAULT_PAGE = 'memory';

function readRoute(): string {
  const id = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] ?? '';
  return PAGES.some((p) => p.id === id) ? id : DEFAULT_PAGE;
}

function useRoute(): string {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const on = () => setRoute(readRoute());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export function App() {
  return (
    <ToastProvider>
      <Gate>
        <Shell />
      </Gate>
    </ToastProvider>
  );
}

function Shell() {
  const route = useRoute();
  const page = PAGES.find((p) => p.id === route) ?? PAGES[0]!;
  const [menuOpen, setMenuOpen] = useState(false);
  const Page = page.component;

  useEffect(() => {
    document.title = `${page.label} · AutoPilot AI`;
    setMenuOpen(false);
    document.getElementById('main')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [page]);

  return (
    <div className="flex min-h-full flex-col sm:flex-row">
      <button
        type="button"
        onClick={() => document.getElementById('main')?.focus()}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-raised focus:px-3 focus:py-2 focus:text-[13px]"
      >
        Skip to content
      </button>

      {/* Narrow screens: a top bar with a menu. */}
      <header className="sticky top-0 z-30 border-b border-line bg-bg sm:hidden">
        <div className="flex h-12 items-center justify-between px-4">
          <span className="text-[13px] font-semibold">AutoPilot AI</span>
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-expanded={menuOpen}
            aria-controls="mobile-nav"
            className="inline-flex h-8 items-center gap-2 rounded-md px-2 text-[13px] text-ink-soft hover:bg-raised hover:text-ink"
          >
            {menuOpen ? <X {...ICON} aria-hidden="true" /> : <Menu {...ICON} aria-hidden="true" />}
            {page.label}
          </button>
        </div>
        {menuOpen && (
          <div id="mobile-nav" className="border-t border-line px-2 pb-3">
            <Nav current={page.id} compact={false} />
            <SidebarFooter compact={false} />
          </div>
        )}
      </header>

      {/* Wider screens: a sidebar, icons only below 900px. */}
      <aside className="sticky top-0 hidden h-screen w-14 shrink-0 flex-col border-r border-line bg-bg sm:flex min-[900px]:w-56">
        <div className="flex h-14 items-center px-4">
          <span className="hidden text-[13px] font-semibold min-[900px]:inline">AutoPilot AI</span>
          <span className="text-[13px] font-semibold min-[900px]:hidden" aria-hidden="true">
            AP
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2">
          <Nav current={page.id} compact />
        </div>
        <div className="border-t border-line px-2 py-3">
          <SidebarFooter compact />
        </div>
      </aside>

      <main id="main" tabIndex={-1} className="min-w-0 flex-1 outline-none">
        <div className="mx-auto w-full max-w-4xl px-5 py-8 sm:px-8 sm:py-10">
          <Page />
        </div>
      </main>
    </div>
  );
}

/** `compact` means "may collapse to icons when the window is narrow". */
function Nav({ current, compact }: { current: string; compact: boolean }) {
  return (
    <nav aria-label="Sections">
      {GROUPS.map((g) => (
        <div key={g} className="mt-4 first:mt-1">
          <p className={cx('mb-1 px-2 text-xs font-medium text-ink-soft', compact && 'sr-only min-[900px]:not-sr-only')}>{g}</p>
          <ul className="flex flex-col gap-0.5">
            {PAGES.filter((p) => p.group === g).map((p) => {
              const active = p.id === current;
              const Icon = p.icon;
              return (
                <li key={p.id}>
                  <a
                    href={`#/${p.id}`}
                    aria-current={active ? 'page' : undefined}
                    title={compact ? p.label : undefined}
                    className={cx(
                      'flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] transition-colors duration-150 motion-reduce:transition-none',
                      compact && 'justify-center min-[900px]:justify-start',
                      active ? 'bg-raised font-medium text-ink' : 'text-ink-soft hover:bg-surface hover:text-ink',
                    )}
                  >
                    <Icon {...ICON} aria-hidden="true" className={cx('shrink-0', active && 'text-accent')} />
                    <span className={cx(compact && 'sr-only min-[900px]:not-sr-only')}>{p.label}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function SidebarFooter({ compact }: { compact: boolean }) {
  const status = useVaultStatus();
  const [busy, setBusy] = useState(false);
  const label = status === 'unlocked' ? 'Vault unlocked' : status === 'locked' ? 'Vault locked' : 'Checking vault';
  return (
    <div className="flex flex-col gap-2">
      <p className={cx('flex items-center gap-2 px-2 text-xs text-ink-soft', compact && 'justify-center min-[900px]:justify-start')} aria-live="polite">
        <span aria-hidden="true" className={cx('size-1.5 shrink-0 rounded-full', status === 'unlocked' ? 'bg-ok' : 'bg-ink-faint')} />
        <span className={cx(compact && 'sr-only min-[900px]:not-sr-only')}>{label}</span>
      </p>
      <button
        type="button"
        disabled={busy || status !== 'unlocked'}
        onClick={async () => {
          setBusy(true);
          try {
            await lock();
          } finally {
            setBusy(false);
          }
        }}
        title={compact ? 'Lock vault' : undefined}
        className={cx(
          'flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] text-ink-soft transition-colors duration-150 hover:bg-surface hover:text-ink disabled:opacity-50 motion-reduce:transition-none',
          compact && 'justify-center min-[900px]:justify-start',
        )}
      >
        <Lock {...ICON} aria-hidden="true" className="shrink-0" />
        <span className={cx(compact && 'sr-only min-[900px]:not-sr-only')}>Lock vault</span>
      </button>
    </div>
  );
}
