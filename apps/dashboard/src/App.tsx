import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, errorMessage, setCsrfToken, UNAUTHORIZED_EVENT } from './lib/api';
import { getHashPath, navigate, splitPath, useRoute } from './lib/router';
import { AppContext } from './lib/app-context';
import { Layout, pageTitleFor } from './components/Layout';
import { useToast } from './components/Toast';
import { Spinner } from './components/Spinner';
import { EmptyState } from './components/EmptyState';
import type { MeResult, Settings, SetupStatus, User } from './lib/types';
import SetupPage from './pages/SetupPage';
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import ContactsPage from './pages/ContactsPage';
import ListsPage from './pages/ListsPage';
import ListMembersPage from './pages/ListMembersPage';
import TemplatesPage from './pages/TemplatesPage';
import TemplateEditorPage from './pages/TemplateEditorPage';
import CampaignsPage from './pages/CampaignsPage';
import CampaignWizardPage from './pages/CampaignWizardPage';
import CampaignDetailPage from './pages/CampaignDetailPage';
import ProvidersPage from './pages/ProvidersPage';
import SettingsPage from './pages/SettingsPage';
import AuditPage from './pages/AuditPage';

type Phase = 'boot' | 'setup' | 'login' | 'ready';

function BootScreen({ message = 'Loading CloudMail…' }: { message?: string }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-4 text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-blue-600 text-white">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          className="h-6 w-6"
          aria-hidden="true"
        >
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M3.5 6.5L12 12.5l8.5-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <p className="text-sm font-medium text-slate-600">{message}</p>
      <Spinner size={20} label="Loading" />
    </div>
  );
}

function NotFoundPage() {
  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      <EmptyState
        icon="search"
        title="Page not found"
        description="The page you are looking for does not exist. Use the navigation on the left to get back on track."
        action={
          <button
            type="button"
            onClick={() => navigate('/')}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            Go to dashboard
          </button>
        }
      />
    </div>
  );
}

export default function App() {
  const route = useRoute();
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>('boot');
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  // Any 401 anywhere in the app sends the user to the login screen.
  useEffect(() => {
    const onUnauthorized = () => {
      const wasAuthenticated = phaseRef.current === 'ready';
      setUser(null);
      setSettings(null);
      if (wasAuthenticated) {
        setPhase('login');
        toast.error('Your session has expired.', 'Please sign in again to continue.');
      }
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [toast]);

  // Boot: setup status first (public), then the session.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const status = await api.get<SetupStatus>('/setup/status');
        if (cancelled) return;
        if (status.needsSetup) {
          setPhase('setup');
          navigate('/setup');
          return;
        }
      } catch {
        /* Backend unreachable or erroring — still try the session check. */
      }
      try {
        const me = await api.get<MeResult>('/auth/me');
        if (cancelled) return;
        setUser(me.user);
        setPhase('ready');
        const current = getHashPath();
        if (current === '/login' || current === '/setup') navigate('/');
      } catch (err) {
        if (cancelled) return;
        setPhase('login');
        if (err instanceof ApiError && err.status !== 401) {
          setBootError(errorMessage(err));
        }
        if (getHashPath() !== '/login') navigate('/login');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const data = await api.get<{ settings: Settings }>('/settings');
      setSettings(data.settings);
    } catch {
      /* Non-fatal: the banner simply stays hidden. */
    }
  }, []);

  useEffect(() => {
    if (phase === 'ready') void refreshSettings();
  }, [phase, refreshSettings]);

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      /* Logging out locally is what matters. */
    }
    setCsrfToken(null);
    setUser(null);
    setSettings(null);
    setPhase('login');
    navigate('/login');
  }, []);

  const handleAuthenticated = useCallback((nextUser: User) => {
    setUser(nextUser);
    setBootError(null);
    setPhase('ready');
    navigate('/');
  }, []);

  const appValue = useMemo(
    () => ({ user, settings, refreshSettings, logout }),
    [user, settings, refreshSettings, logout],
  );

  const segments = splitPath(route);

  let content: ReactNode;
  if (phase === 'boot') {
    content = <BootScreen />;
  } else if (phase === 'setup') {
    content = <SetupPage onComplete={handleAuthenticated} />;
  } else if (phase === 'login') {
    content = <LoginPage bootError={bootError} onLoggedIn={handleAuthenticated} />;
  } else {
    const root = segments[0] ?? '';
    let page: ReactNode;
    switch (root) {
      case '':
        page = <DashboardPage />;
        break;
      case 'contacts':
        page = <ContactsPage />;
        break;
      case 'lists':
        page = segments[1] ? (
          <ListMembersPage key={segments[1]} listId={segments[1]} />
        ) : (
          <ListsPage />
        );
        break;
      case 'templates':
        page = !segments[1] ? (
          <TemplatesPage />
        ) : (
          <TemplateEditorPage
            key={segments[1]}
            templateId={segments[1] === 'new' ? null : segments[1]}
          />
        );
        break;
      case 'campaigns':
        if (segments[1] === 'new') {
          page = <CampaignWizardPage />;
        } else if (segments[1]) {
          page = <CampaignDetailPage key={segments[1]} campaignId={segments[1]} />;
        } else {
          page = <CampaignsPage />;
        }
        break;
      case 'providers':
        page = <ProvidersPage />;
        break;
      case 'settings':
        page = <SettingsPage />;
        break;
      case 'audit':
        page = <AuditPage />;
        break;
      default:
        page = <NotFoundPage />;
    }

    content = (
      <Layout
        path={route}
        title={pageTitleFor(route)}
        user={user}
        settings={settings}
        onLogout={() => void logout()}
      >
        {page}
      </Layout>
    );
  }

  return <AppContext.Provider value={appValue}>{content}</AppContext.Provider>;
}
