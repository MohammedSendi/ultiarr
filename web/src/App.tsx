import { useEffect, useRef } from 'react';
import { Icon, Logo, type IconName } from './components/icons';
import { useOpenJobs } from './components/JobCard';
import { StatusIndicator } from './components/Status';
import { ConfirmHost, EmptyState, IconButton } from './components/ui';
import { Link, matchPath, useLocation } from './lib/router';
import { useTheme } from './lib/theme';
import { ToastHost } from './lib/toast';
import { ActivityPage } from './pages/Activity';
import { CalendarPage } from './pages/Calendar';
import { ChatPage } from './pages/Chat';
import { LibraryPage } from './pages/Library';
import { MediaDetailPage } from './pages/MediaDetail';
import { SettingsPage } from './pages/Settings';

const NAV: { to: string; label: string; icon: IconName }[] = [
  { to: '/', label: 'Chat', icon: 'chat' },
  { to: '/library', label: 'Library', icon: 'library' },
  { to: '/activity', label: 'Activity', icon: 'activity' },
  { to: '/calendar', label: 'Calendar', icon: 'calendar' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

function isActive(to: string, path: string) {
  return to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`);
}

function NavLinks({ path, className }: { path: string; className: string }) {
  const jobs = useOpenJobs();
  const needsYou = (jobs.data ?? []).filter((j) => j.state === 'needs_choice' || j.state === 'needs_approval').length;
  return (
    <>
      {NAV.map((n) => {
        const active = isActive(n.to, path);
        const badge = n.to === '/activity' && needsYou > 0 ? needsYou : 0;
        return (
          <Link key={n.to} to={n.to} className={`${className}${active ? ' active' : ''}`} aria-current={active ? 'page' : undefined}>
            <span className="nav-icon">
              <Icon name={n.icon} size={20} />
              {badge > 0 && <span className="nav-badge" aria-hidden="true" />}
            </span>
            <span className="nav-label">{n.label}</span>
            {badge > 0 && (
              <span className="nav-count" title={`${badge} waiting for your choice`}>
                {badge}
                <span className="sr-only"> waiting for your choice</span>
              </span>
            )}
          </Link>
        );
      })}
    </>
  );
}

function ThemeToggle() {
  const [theme, toggle] = useTheme();
  return <IconButton icon={theme === 'dark' ? 'sun' : 'moon'} label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onClick={toggle} />;
}

function Route({ path }: { path: string }) {
  if (path === '/') return <ChatPage />;
  if (path === '/library') return <LibraryPage />;
  const media = matchPath('/library/:id', path);
  if (media && /^\d+$/.test(media.id)) return <MediaDetailPage id={Number(media.id)} key={media.id} />;
  if (path === '/activity') return <ActivityPage />;
  if (path === '/calendar') return <CalendarPage />;
  if (path === '/settings') return <SettingsPage />;
  return (
    <div className="page">
      <EmptyState icon="search" title="There is nothing at this address" action={<Link to="/" className="btn btn-primary btn-md">Go to chat</Link>}>
        The page may have moved, or the link is wrong.
      </EmptyState>
    </div>
  );
}

export function App() {
  const { path } = useLocation();
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
    const label = NAV.find((n) => isActive(n.to, path))?.label;
    document.title = label ? `${label} · ultiarr` : 'ultiarr';
  }, [path]);

  return (
    <div className="app">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <aside className="sidebar">
        <div className="sidebar-top">
          <Link to="/" className="brand" aria-label="ultiarr home">
            <Logo />
            <span className="brand-name">ultiarr</span>
          </Link>
          <ThemeToggle />
        </div>
        <nav className="side-nav" aria-label="Main">
          <NavLinks path={path} className="side-link" />
        </nav>
        <div className="sidebar-foot">
          <StatusIndicator variant="sidebar" />
        </div>
      </aside>

      <header className="topbar">
        <Link to="/" className="brand" aria-label="ultiarr home">
          <Logo size={24} />
          <span className="brand-name">ultiarr</span>
        </Link>
        <span className="spacer" />
        <StatusIndicator variant="topbar" />
        <ThemeToggle />
      </header>

      <main className="main" id="main" ref={mainRef} tabIndex={-1}>
        <Route path={path} />
      </main>

      <nav className="tabbar" aria-label="Main">
        <NavLinks path={path} className="tab-link" />
      </nav>

      <ToastHost />
      <ConfirmHost />
    </div>
  );
}
