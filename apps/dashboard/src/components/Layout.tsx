import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import { Button } from './Button';
import { createContext, useContext } from 'react';
import { navigate } from '../lib/router';
import type { Settings, User } from '../lib/types';

/**
 * Lets a page override the top-bar title (e.g. show a campaign name
 * instead of the generic section title).
 */
export const PageTitleContext = createContext<(title: string | null) => void>(() => undefined);

export function usePageTitle(title: string | null): void {
  const setTitle = useContext(PageTitleContext);
  useEffect(() => {
    setTitle(title);
    return () => setTitle(null);
  }, [setTitle, title]);
}

export interface NavItem {
  path: string;
  label: string;
  icon: IconName;
}

export const NAV_ITEMS: NavItem[] = [
  { path: '/', label: 'Dashboard', icon: 'dashboard' },
  { path: '/contacts', label: 'Contacts', icon: 'users' },
  { path: '/lists', label: 'Lists', icon: 'list' },
  { path: '/templates', label: 'Templates', icon: 'template' },
  { path: '/campaigns', label: 'Campaigns', icon: 'campaign' },
  { path: '/providers', label: 'Providers', icon: 'server' },
  { path: '/settings', label: 'Settings', icon: 'settings' },
  { path: '/audit', label: 'Audit log', icon: 'audit' },
];

export function pageTitleFor(path: string): string {
  const segments = path.split('/').filter(Boolean);
  const first = segments[0];
  if (!first) return 'Dashboard';
  const match = NAV_ITEMS.find((item) => item.path === `/${first}`);
  if (match) return match.label;
  if (first === 'campaigns') return 'Campaign';
  if (first === 'lists') return 'List';
  if (first === 'templates') return 'Template';
  return 'CloudMail';
}

function NavLink({
  item,
  active,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  onNavigate: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-medium transition ${
        active
          ? 'bg-blue-50 text-blue-700'
          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
      }`}
    >
      <Icon name={item.icon} className="h-5 w-5 shrink-0" />
      <span className="truncate">{item.label}</span>
    </button>
  );
}

function SidebarContent({
  path,
  user,
  onNavigate,
}: {
  path: string;
  user: User | null;
  onNavigate: () => void;
}) {
  const activeRoot = `/${path.split('/').filter(Boolean)[0] ?? ''}`;
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2.5 px-4 py-5">
        <span
          aria-hidden="true"
          className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white"
        >
          <Icon name="mail" className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-slate-900">CloudMail</p>
          <p className="truncate text-xs text-slate-500">Automator</p>
        </div>
      </div>
      <nav aria-label="Main navigation" className="flex-1 space-y-1 px-3 pb-4">
        {NAV_ITEMS.map((item) => (
          <NavLink
            key={item.path}
            item={item}
            active={item.path === activeRoot}
            onNavigate={() => {
              navigate(item.path);
              onNavigate();
            }}
          />
        ))}
      </nav>
      {user ? (
        <div className="border-t border-slate-100 px-4 py-4">
          <p className="truncate text-xs font-medium text-slate-700" title={user.email}>
            {user.email}
          </p>
          <p className="mt-0.5 text-xs text-slate-400">Signed in as {user.role}</p>
        </div>
      ) : null}
    </div>
  );
}

export interface WarningBannerProps {
  settings: Settings | null;
}

/** Persistent banner shown while an emergency stop / global pause is active. */
export function WarningBanner({ settings }: WarningBannerProps) {
  if (!settings) return null;
  const items: { key: string; tone: string; title: string; body: string; icon: IconName }[] = [];
  if (settings.emergencyStop) {
    items.push({
      key: 'emergency',
      tone: 'border-red-300 bg-red-50 text-red-800',
      title: 'Emergency stop is ON',
      body: 'All sending is blocked. Campaigns cannot be activated until you turn it off in Settings.',
      icon: 'alert',
    });
  }
  if (settings.globalPause) {
    items.push({
      key: 'pause',
      tone: 'border-amber-300 bg-amber-50 text-amber-900',
      title: 'Sending is globally paused',
      body: 'Queued campaigns will not deliver until you resume sending in Settings.',
      icon: 'pause',
    });
  }
  if (items.length === 0) return null;

  return (
    <div className="mb-5 space-y-2">
      {items.map((item) => (
        <div
          key={item.key}
          role="alert"
          className={`flex flex-wrap items-start gap-3 rounded-lg border px-4 py-3 text-sm ${item.tone}`}
        >
          <Icon name={item.icon} className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{item.title}</p>
            <p className="mt-0.5 opacity-90">{item.body}</p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => navigate('/settings')}
            className="shrink-0"
          >
            Open settings
          </Button>
        </div>
      ))}
    </div>
  );
}

export interface LayoutProps {
  path: string;
  title: string;
  user: User | null;
  settings: Settings | null;
  onLogout: () => void;
  children: ReactNode;
  /** Extra controls rendered in the top bar (page-level actions). */
  topbarActions?: ReactNode;
}

export function Layout({
  path,
  title,
  user,
  settings,
  onLogout,
  children,
  topbarActions,
}: LayoutProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [customTitle, setCustomTitle] = useState<string | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const hamburgerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMenuOpen(false);
  }, [path]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        hamburgerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  return (
    <PageTitleContext.Provider value={setCustomTitle}>
      <div className="min-h-screen">
        <button
          type="button"
          onClick={() => {
            mainRef.current?.focus();
            mainRef.current?.scrollIntoView({ block: 'start' });
          }}
          className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[80] focus:rounded-lg focus:bg-blue-600 focus:px-4 focus:py-2 focus:text-sm focus:text-white"
        >
          Skip to content
        </button>

        {/* Desktop sidebar */}
        <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 border-r border-slate-200 bg-white lg:block">
          <SidebarContent path={path} user={user} onNavigate={() => undefined} />
        </aside>

        {/* Mobile drawer */}
        {menuOpen ? (
          <div className="fixed inset-0 z-40 lg:hidden" id="mobile-navigation">
            <div
              className="absolute inset-0 bg-slate-900/40"
              onClick={() => setMenuOpen(false)}
              aria-hidden="true"
            />
            <div className="absolute inset-y-0 left-0 w-72 max-w-[85vw] border-r border-slate-200 bg-white shadow-2xl">
              <div className="flex justify-end p-2">
                <button
                  type="button"
                  onClick={() => setMenuOpen(false)}
                  aria-label="Close navigation menu"
                  className="rounded-lg p-2 text-slate-500 hover:bg-slate-100"
                >
                  <Icon name="close" className="h-5 w-5" />
                </button>
              </div>
              <SidebarContent path={path} user={user} onNavigate={() => setMenuOpen(false)} />
            </div>
          </div>
        ) : null}

        <div className="lg:pl-64">
          <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
            <div className="flex h-16 items-center gap-3 px-4 sm:px-6 lg:px-8">
              <button
                ref={hamburgerRef}
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                aria-expanded={menuOpen}
                aria-label="Open navigation menu"
                className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 lg:hidden"
              >
                <Icon name="menu" className="h-5 w-5" />
              </button>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-base font-semibold text-slate-900">
                  {customTitle ?? title}
                </h1>
              </div>
              <div className="flex items-center gap-2">{topbarActions}</div>
              <Button
                variant="ghost"
                size="sm"
                icon={<Icon name="logout" className="h-4 w-4" />}
                onClick={onLogout}
                className="hidden sm:inline-flex"
              >
                Sign out
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={onLogout}
                aria-label="Sign out"
                className="sm:hidden"
                icon={<Icon name="logout" className="h-4 w-4" />}
              />
            </div>
          </header>

          <main
            ref={mainRef}
            tabIndex={-1}
            className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8"
          >
            <WarningBanner settings={settings} />
            {children}
          </main>
        </div>
      </div>
    </PageTitleContext.Provider>
  );
}
