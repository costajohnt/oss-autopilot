import { useState, useMemo, useEffect, useRef } from 'preact/hooks';
import { LocationProvider, useLocation } from 'preact-iso';
import { useDashboard, AUTO_REFRESH_FAILURE_THRESHOLD } from './hooks/use-dashboard';
import { useTheme, type Theme } from './hooks/use-theme';
import { useCelebration } from './hooks/use-celebration';
import { StatsBar } from './components/stats-bar';
import { FilterBar, type Filters } from './components/filter-bar';
import { PRList } from './components/pr-list';
import { PRDetail } from './components/pr-detail';
import { LazyChartPanel } from './components/chart-panel-lazy';
import { IssueList } from './components/issue-list';
import { RecentActivity } from './components/recent-activity';
import { MergedPRList } from './components/merged-pr-list';
import { ClosedPRList } from './components/closed-pr-list';
import { VettedIssueList } from './components/vetted-issue-list';
import { SkeletonLoader } from './components/skeleton-loader';
import { ThemeToggle } from './components/theme-toggle';
import { CelebrationToast } from './components/celebration-toast';
import { attentionBucketOf, formatRelativeTime, refreshLabel, searchText } from './utils';
import type { DashboardStats, FetchedPR } from './types';

interface DashboardHeaderProps {
  stats: DashboardStats;
  loading: boolean;
  refreshing: boolean;
  lastUpdated: number | null;
  onRefresh: () => void;
  theme: Theme;
  onToggleTheme: () => void;
  onCelebrate: () => void;
}

function RefreshIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <path d="M14 8A6 6 0 1 1 8 2" />
      <path d="M8 2L11 2L11 5" />
    </svg>
  );
}

/** How often the header re-renders so the relative "Updated Xm ago" label
 * ticks (#1459). Purely cosmetic — no network calls ride this interval. */
const RELATIVE_TIME_TICK_MS = 30_000;

function DashboardHeader({
  stats,
  loading,
  refreshing,
  lastUpdated,
  onRefresh,
  theme,
  onToggleTheme,
  onCelebrate,
}: DashboardHeaderProps) {
  // formatRelativeTime is computed at render only, so without this tick an
  // overnight tab would say "Updated just now" against 12-hour-old data
  // (#1459). The state value is unused; bumping it schedules the re-render.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), RELATIVE_TIME_TICK_MS);
    return () => clearInterval(id);
  }, []);

  return (
    <header class="dashboard-header">
      <div class="header-brand">
        <img class="header-icon" src="/favicon.svg" alt="" width="72" height="72" />
        <h1>OSS Autopilot</h1>
      </div>
      <div class="header-bar">
        <div class="header-stats">
          <span>
            <span class="val" style={{ color: 'var(--green)' }}>
              {stats.activePRs}
            </span>{' '}
            active
          </span>
          <span class="header-sep" />
          <span>
            <span class="val" style={{ color: 'var(--purple)' }}>
              {stats.mergedPRs}
            </span>{' '}
            merged
          </span>
          <span class="header-sep" />
          <span>
            <span class="val" style={{ color: 'var(--amber)' }}>
              {stats.mergeRate}
            </span>{' '}
            merge rate
          </span>
        </div>
        <div class="header-right">
          {lastUpdated && <span class="last-updated">{formatRelativeTime(lastUpdated)}</span>}
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <button type="button" class="celebrate-btn" onClick={onCelebrate} aria-label="Celebrate">
            🎉
          </button>
          <button class="refresh-btn" onClick={onRefresh} disabled={loading || refreshing}>
            {loading || refreshing ? <span class="spinner" /> : <RefreshIcon />}
            {refreshLabel(loading, refreshing)}
          </button>
        </div>
      </div>
    </header>
  );
}

// Explicit route table (#1052). Any path outside this set renders a 404 view
// rather than silently falling through to the dashboard home.
const KNOWN_ROUTES = new Set(['/', '/merged', '/closed', '/issues']);

// Stable fallback for the pre-data render states so the hoisted memos below
// keep referentially-equal deps while `data` is null (#1369).
const EMPTY_ACTIVE_PRS: FetchedPR[] = [];

function AppContent() {
  const {
    data,
    loading,
    refreshing,
    error,
    clearError,
    refresh,
    performAction,
    lastUpdated,
    stale,
    staleReason,
    autoRefreshFailures,
  } = useDashboard();
  const { theme, toggleTheme } = useTheme();
  const {
    celebration,
    dismiss: dismissCelebration,
    trigger: triggerCelebration,
  } = useCelebration(data?.stats.mergedPRs);
  const [filters, setFilters] = useState<Filters>({ status: 'all', repo: 'all', search: '' });
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [shelvedOpen, setShelvedOpen] = useState(false);
  const { path, route } = useLocation();
  const routeHeadingRef = useRef<HTMLHeadingElement | null>(null);

  // Route-change focus management (#1052). When the path changes, move
  // keyboard focus to the active view's primary heading so screen readers
  // announce the new view. Using tabIndex=-1 on the h2 lets programmatic
  // focus succeed without placing the heading in the normal tab order.
  useEffect(() => {
    routeHeadingRef.current?.focus({ preventScroll: false });
  }, [path]);

  // Glanceable tab title (#1059 L8). Prefix the needs-addressing count so
  // users with a backgrounded tab can see "(2) OSS Autopilot" and react.
  // Counting here instead of memoing because the dep list is already minimal.
  useEffect(() => {
    // Counts the shelved-filtered set so the tab prefix matches the StatsBar
    // headline (#1352) — digest.openPRs deliberately includes shelved PRs.
    // Derived inline (not from the activePRs memo) because this effect sits
    // above the memo declarations and hook order must stay stable (#1369).
    const shelved = new Set(data?.shelvedPRUrls ?? []);
    const needCount = (data?.activePRs ?? []).filter(
      (pr) => !shelved.has(pr.url) && attentionBucketOf(pr) === 'needs_attention',
    ).length;
    document.title = needCount > 0 ? `(${needCount}) OSS Autopilot` : 'OSS Autopilot Dashboard';
  }, [data?.activePRs, data?.shelvedPRUrls]);

  // Global Shift+C fires a celebration (#940). Ignored when the user is
  // typing into an input/textarea/contenteditable so the shortcut doesn't
  // steal keystrokes during search or note-taking, and when another modifier
  // is held: Cmd/Ctrl+Shift+C is the browser's inspect-element shortcut (#2172).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const hasOtherModifier = e.metaKey || e.ctrlKey || e.altKey;
      if (hasOtherModifier || !e.shiftKey || e.key !== 'C') return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return;
      }
      e.preventDefault();
      triggerCelebration();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [triggerCelebration]);

  const shelvedUrls = useMemo(() => new Set(data?.shelvedPRUrls ?? []), [data?.shelvedPRUrls]);

  // All hooks must run on every render path: preact/hooks is positional,
  // so a hook below the early returns shifts slots whenever the component
  // transitions between the loading/error states and the loaded tree, which
  // silently corrupts memo state (#1369). These derivations therefore live
  // above the guards and read from a stable empty fallback while `data` is
  // null. Memoized so `filter` over hundreds of PRs doesn't rerun on
  // unrelated state changes (#1058 M37).
  const activePRList = data?.activePRs ?? EMPTY_ACTIVE_PRS;
  const repos = useMemo(() => [...new Set(activePRList.map((pr) => pr.repo))].sort(), [activePRList]);
  const statuses = useMemo(() => [...new Set(activePRList.map((pr): string => pr.status))].sort(), [activePRList]);

  // The option lists follow the current PRs, so a selected value can vanish:
  // move the last "Needs Addressing" PR to waiting and the select went blank
  // over "No PRs to display" (#2172). Fall back to "all" when that happens.
  // An empty list is left alone: a degraded refresh can hand back no PRs at
  // all, and the filter should still be there when they come back.
  useEffect(() => {
    if (activePRList.length === 0) return;
    const status = filters.status === 'all' || statuses.includes(filters.status) ? filters.status : 'all';
    const repo = filters.repo === 'all' || repos.includes(filters.repo) ? filters.repo : 'all';
    if (status !== filters.status || repo !== filters.repo) setFilters((f) => ({ ...f, status, repo }));
  }, [activePRList.length, filters.status, filters.repo, statuses, repos]);

  const filteredPRs = useMemo(() => {
    return activePRList.filter((pr) => {
      if (filters.status !== 'all' && pr.status !== filters.status) return false;
      if (filters.repo !== 'all' && pr.repo !== filters.repo) return false;
      if (filters.search && !searchText(pr).includes(filters.search.toLowerCase())) return false;
      return true;
    });
  }, [activePRList, filters.status, filters.repo, filters.search]);

  const activePRs = useMemo(() => activePRList.filter((pr) => !shelvedUrls.has(pr.url)), [activePRList, shelvedUrls]);

  if (loading && !data) {
    return (
      <div class="skeleton-wrapper">
        <SkeletonLoader />
        <div class="shell-center shell-center--skeleton">
          <p class="shell-status">Loading dashboard data...</p>
        </div>
      </div>
    );
  }

  if (error && !data) {
    return (
      <div class="shell-center" role="alert">
        <p class="shell-status shell-error">Failed to load dashboard data</p>
        <p class="shell-detail">{error}</p>
        <button class="shell-retry" onClick={() => window.location.reload()}>
          Retry
        </button>
      </div>
    );
  }

  if (!data) return null;

  const headerProps: DashboardHeaderProps = {
    stats: data.stats,
    loading,
    refreshing,
    lastUpdated,
    onRefresh: refresh,
    theme,
    onToggleTheme: toggleTheme,
    onCelebrate: triggerCelebration,
  };

  // Shared partial-data banner — rendered on every route so users don't
  // lose the "showing partial data" signal when navigating to /merged
  // etc., where the affected arrays (allMergedPRs, allClosedPRs) are the
  // primary content. See #1035. "Operations" rather than "fetches": the
  // list also carries persistence failures since #1447.
  const partialBanner =
    data.partialFailures && data.partialFailures.length > 0 ? (
      <div class="partial-banner" role="status" aria-live="polite">
        <span>
          Showing partial data — {data.partialFailures.length} background operation
          {data.partialFailures.length === 1 ? '' : 's'} failed ({data.partialFailures.join(', ')}). Some sections may
          be incomplete; try refreshing.
        </span>
      </div>
    ) : null;

  // Staleness banner (#1446 items 1 and 4) — the server's X-Dashboard-Stale
  // header finally gets a consumer, and repeated background auto-refresh
  // failures stop being console-only. Non-blocking: cached data still renders.
  const staleCause = staleReason ? ` (${staleReason})` : '';
  const staleMessage = stale
    ? `Dashboard data may be stale${staleCause} — the server is serving cached data. Try refreshing.`
    : autoRefreshFailures >= AUTO_REFRESH_FAILURE_THRESHOLD
      ? `Background refresh failed ${autoRefreshFailures} times in a row${staleCause} — data may be out of date. Try refreshing.`
      : null;
  const staleBanner = staleMessage ? (
    <div class="partial-banner stale-banner" role="status" aria-live="polite">
      <span>{staleMessage}</span>
    </div>
  ) : null;

  // Error banner — hoisted out of the home-route return (#1446 item 3) so a
  // failed Refresh click on /merged, /closed, /issues or the 404 view gives
  // feedback instead of nothing.
  const errorBanner = error ? (
    <div class="error-banner" role="alert">
      <span>{error}</span>
      <button class="error-banner-dismiss" onClick={clearError}>
        Dismiss
      </button>
    </div>
  ) : null;

  // Every route renders the same banner stack, in severity order.
  const banners = (
    <>
      {errorBanner}
      {staleBanner}
      {partialBanner}
    </>
  );

  // Route: /merged — show all merged PRs
  if (path === '/merged') {
    const mergedPRs = data.allMergedPRs ?? [];
    return (
      <div class="dashboard">
        <DashboardHeader {...headerProps} />
        {banners}
        <main id="main-content" class="dashboard-main">
          <h2 ref={routeHeadingRef} tabIndex={-1} class="visually-hidden">
            Merged pull requests
          </h2>
          <MergedPRList mergedPRs={mergedPRs} repoMetadata={data.repoMetadata} onBack={() => route('/')} />
        </main>
        <CelebrationToast celebration={celebration} onDismiss={dismissCelebration} />
      </div>
    );
  }

  // Route: /closed — show all closed PRs
  if (path === '/closed') {
    const closedPRs = data.allClosedPRs ?? [];
    return (
      <div class="dashboard">
        <DashboardHeader {...headerProps} />
        {banners}
        <main id="main-content" class="dashboard-main">
          <h2 ref={routeHeadingRef} tabIndex={-1} class="visually-hidden">
            Closed pull requests
          </h2>
          <ClosedPRList closedPRs={closedPRs} onBack={() => route('/')} />
        </main>
        <CelebrationToast celebration={celebration} onDismiss={dismissCelebration} />
      </div>
    );
  }

  // Route: /issues — show vetted issue list
  if (path === '/issues') {
    return (
      <div class="dashboard">
        <DashboardHeader {...headerProps} />
        {banners}
        <main id="main-content" class="dashboard-main">
          <h2 ref={routeHeadingRef} tabIndex={-1} class="visually-hidden">
            Vetted issues
          </h2>
          {data.vettedIssues ? (
            <VettedIssueList
              vettedIssues={data.vettedIssues}
              repoMetadata={data.repoMetadata}
              onBack={() => route('/')}
            />
          ) : (
            <div class="merged-view merged-view--full-width">
              <div class="merged-view-header">
                <button class="merged-view-back" onClick={() => route('/')} type="button">
                  &larr; Back
                </button>
                <div>
                  <h2 class="merged-view-title">Vetted Issues</h2>
                </div>
              </div>
              <div class="merged-view-empty">
                No vetted issue list found. Configure one via /setup-oss or create a potential-issue-list.md file.
              </div>
            </div>
          )}
        </main>
        <CelebrationToast celebration={celebration} onDismiss={dismissCelebration} />
      </div>
    );
  }

  // Route: 404 — unknown path (#1052). Explicit view instead of silently
  // falling through to the dashboard home.
  if (!KNOWN_ROUTES.has(path)) {
    return (
      <div class="dashboard">
        <DashboardHeader {...headerProps} />
        {banners}
        <main id="main-content" class="dashboard-main">
          <div class="merged-view merged-view--full-width" role="alert">
            <div class="merged-view-header">
              <button class="merged-view-back" onClick={() => route('/')} type="button">
                &larr; Back to dashboard
              </button>
              <div>
                <h2 ref={routeHeadingRef} tabIndex={-1} class="merged-view-title">
                  Page not found
                </h2>
              </div>
            </div>
            <div class="merged-view-empty">
              <p>
                The path <code>{path}</code> doesn&apos;t match any known route. Try the dashboard home, or one of the
                stat pills to navigate to merged / closed / issue views.
              </p>
            </div>
          </div>
        </main>
        <CelebrationToast celebration={celebration} onDismiss={dismissCelebration} />
      </div>
    );
  }

  // Default route: dashboard home. The PR-list derivations (repos, statuses,
  // filteredPRs, activePRs) are memoized above the early returns (#1369).
  const selectedPR = selectedUrl ? (data.activePRs.find((pr) => pr.url === selectedUrl) ?? null) : null;

  // #1352: counts come from the same attention-bucket classifier the CLI
  // brief uses, so the headline number matches `N need attention` exactly.
  const needAttentionCount = activePRs.filter((pr) => attentionBucketOf(pr) === 'needs_attention').length;
  const stuckCICount = activePRs.filter((pr) => attentionBucketOf(pr) === 'stuck_ci').length;
  const dormantFollowupCount = activePRs.filter((pr) => attentionBucketOf(pr) === 'dormant_followup').length;
  const waitingCount = activePRs.filter((pr) => attentionBucketOf(pr) === 'waiting').length;

  const scrollTo = (id: string) => {
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div class="dashboard">
      <DashboardHeader {...headerProps} />

      {banners}

      <main id="main-content" class="dashboard-main">
        <h2 ref={routeHeadingRef} tabIndex={-1} class="visually-hidden">
          Dashboard
        </h2>
        <div class="animate-in delay-1">
          <StatsBar
            stats={data.stats}
            needAttentionCount={needAttentionCount}
            stuckCICount={stuckCICount}
            dormantFollowupCount={dormantFollowupCount}
            waitingCount={waitingCount}
            onNeedAttentionClick={() => scrollTo('section-action')}
            onStuckCIClick={() => scrollTo('section-stuck')}
            onDormantFollowupClick={() => scrollTo('section-dormant')}
            onWaitingClick={() => scrollTo('section-waiting')}
            onShelvedClick={() => {
              setShelvedOpen(true);
              // Delay scroll slightly so the section renders before scrolling
              setTimeout(() => scrollTo('section-shelved'), 50);
            }}
            onMergedClick={() => route('/merged')}
            onClosedClick={() => route('/closed')}
            onIssuesClick={() => route('/issues')}
          />
        </div>
        <div class="animate-in delay-2">
          <FilterBar
            filters={filters}
            onFilterChange={setFilters}
            repos={repos}
            statuses={statuses}
            totalCount={data.activePRs.length}
            filteredCount={filteredPRs.length}
          />
        </div>

        <div class="dashboard-content animate-in delay-3">
          <PRList
            prs={filteredPRs}
            selectedUrl={selectedUrl}
            onSelect={setSelectedUrl}
            shelvedUrls={shelvedUrls}
            shelvedOpen={shelvedOpen}
            onShelvedToggle={() => setShelvedOpen(!shelvedOpen)}
          />
          {selectedPR && (
            <PRDetail
              pr={selectedPR}
              isShelved={shelvedUrls.has(selectedPR.url)}
              isDormantShelved={data.dormantShelvedPRUrls?.includes(selectedPR.url) ?? false}
              onAction={performAction}
              onClose={() => setSelectedUrl(null)}
            />
          )}
        </div>

        <div class="animate-in delay-4">
          <LazyChartPanel
            monthlyMerged={data.monthlyMerged}
            monthlyOpened={data.monthlyOpened}
            monthlyClosed={data.monthlyClosed}
            topRepos={data.topRepos}
            theme={theme}
          />
        </div>

        <div class="animate-in delay-5">
          <RecentActivity
            mergedPRs={data.recentlyMergedPRs ?? []}
            closedPRs={data.recentlyClosedPRs ?? []}
            autoUnshelvedPRs={data.autoUnshelvedPRs ?? []}
          />
        </div>

        <div class="animate-in delay-6">
          <IssueList issues={data.issueResponses} onAction={performAction} />
        </div>
      </main>
      <CelebrationToast celebration={celebration} onDismiss={dismissCelebration} />
    </div>
  );
}

export function App() {
  return (
    <LocationProvider>
      <a class="skip-link" href="#main-content">
        Skip to main content
      </a>
      <AppContent />
    </LocationProvider>
  );
}
