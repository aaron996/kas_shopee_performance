import { getAppPermissions } from './utils/appRoles';
import MobileNavigation from './components/MobileNavigation';
import IconInteractions from './components/ui/IconInteractions';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import ExecutiveSummaryModal from './components/ExecutiveSummaryModal';
import DataSourceManagerModal from './components/DataSourceManagerModal';
import AuthModal from './components/AuthModal';
import { checkEmailAllowed } from './utils/authPolicy';
import { getLocalPreviewUser } from './utils/localPreviewAuth';
import { clearWeatherPreference } from './utils/weather.js';
import ClientSelectModal from './components/ClientSelectModal';
import CommandPalette from './components/CommandPalette';
import ChatPanel from './components/ChatPanel';
import { MIEN_REGIONS, GXT_REGION_BY_MIEN } from './data/defaultDataset';
import { readDashboardView, saveDashboardView, dataCoverage, formatCompositeCoverage, getVietnamBusinessDay } from './utils/dashboardState';
import { usesCa1Source } from './utils/scopeSupport';
import StatusNotice from './components/ui/StatusNotice';
import { syncAllGoogleSheetTabs } from './utils/googleSheetsSync';
import { fetchSupabaseSheetSync } from './utils/supabaseSheetSync';
import { groupDatesByWeek, normalizeDashboardRows, filterRowsByScope, collectHubTypes } from './utils/dataProcessor';
import { supabase } from './utils/supabaseClient';
import useAppUsage from './hooks/useAppUsage.js';
import useModuleNavigation from './hooks/useModuleNavigation.js';

import ModuleSurfaceOutlet from './modules/ModuleSurfaceOutlet.jsx';
import { moduleRegistry, preloadDashboardModules } from './modules/moduleRegistry.jsx';
import { isReportDataLoading, pendingReportDatasets } from './utils/reportLoading.js';
import BrandSplash from './components/BrandSplash.jsx';
import { hasSeenIntroToday, markIntroSeen } from './utils/introSeen.js';
import { clientVisitToken,needsClientChoice, saveClientChoice } from './utils/clientOnboarding.js';
import { loadSyncSnapshot, saveSyncSnapshot, clearSyncSnapshot, isSameVietnamDay } from './utils/syncCache.js';
import { fingerprintSnapshot, readFreshnessMarks, hasNewerData } from './utils/dataFreshness.js';
import { overviewMtdLoader } from './utils/overviewMtdLoader.js';

const LOCAL_PREVIEW_USER = getLocalPreviewUser();
import { useToast } from './components/ui/Toast';
import { RadioProvider } from './modules/performance-ranking/RadioProvider.jsx';
import RadioFloatingLayer from './modules/performance-ranking/RadioFloatingLayer.jsx';
import { normalizeClientFilter, REVERSE_CLIENT } from './utils/clientLabels';
import { fetchDailyRangeRows, addDays, clearWeeklyCache } from './utils/weeklyKpi';

const ACCESS_LOGGED_KEY_PREFIX = 'ghn_access_logged:';
const ACCESS_LOG_RETRY_DELAYS = [0, 1500, 5000];
const accessLogRequests = new Set();

// "Dữ liệu mới" probe: 5 single-row reads, so it can run while the tab is open
// without adding meaningful load (a full snapshot is 150-200 paged requests).
const FRESHNESS_POLL_MS = 10 * 60 * 1000;
const FRESHNESS_MIN_INTERVAL_MS = 2 * 60 * 1000;

async function recordAccess(email) {
  const normalizedEmail = email.trim().toLowerCase();
  const loggedKey = `${ACCESS_LOGGED_KEY_PREFIX}${normalizedEmail}`;

  if (sessionStorage.getItem(loggedKey) || accessLogRequests.has(normalizedEmail)) {
    return;
  }

  accessLogRequests.add(normalizedEmail);
  let lastError;

  try {
    for (const delay of ACCESS_LOG_RETRY_DELAYS) {
      if (delay) {
        await new Promise(resolve => window.setTimeout(resolve, delay));
      }

      const { error } = await supabase
        .from('access_logs')
        .insert([{ email: normalizedEmail }]);

      if (!error) {
        sessionStorage.setItem(loggedKey, 'true');
        return;
      }

      lastError = error;
    }

    console.error('Failed to record access after retries:', lastError);
  } finally {
    accessLogRequests.delete(normalizedEmail);
  }
}

export default function App() {
  const showToast = useToast();
  const [deniedEmail, setDeniedEmail] = useState('');
  const [currentUser, setCurrentUser] = useState(() => {
    if (LOCAL_PREVIEW_USER) return LOCAL_PREVIEW_USER;
    try {
      const saved = localStorage.getItem('ghn_user');
      if (saved) {
        const parsed = JSON.parse(saved);
        // Optimistic first paint only: the allowlist lives in the database, so
        // the authoritative check runs in applySession below.
        if (parsed && typeof parsed.email === 'string' && parsed.email.includes('@')) {
          // isDevAdmin is intentionally NOT trusted from localStorage here —
          // localStorage is fully attacker-controlled (anyone can edit it via
          // DevTools). Force it false on this optimistic first paint; the
          // getSession()/onAuthStateChange effect below re-derives it from
          // the real, server-verified JWT email and is the only place this
          // flag may flip true. Otherwise the Dev Admin nav item would flash
          // visible for anyone who fakes `email: 'vinhlt@ghn.vn'` in storage,
          // even though the underlying data stays protected by Supabase RLS.
          return {
            ...parsed,
            ...getAppPermissions('user')
          };
        }
      }
    } catch (e) {
      console.error(e);
    }
    return null;
  });

  const [initialView] = useState(() => readDashboardView(sessionStorage, window.location.search));
  const [activeTab, setActiveTab] = useModuleNavigation(initialView.tab);
  const [codSuspicionFilters, setCodSuspicionFilters] = useState({ suspicionType: 'ALL', warehouse: 'ALL', region: 'ALL', province: 'ALL', searchQuery: '' });
  const [codSuspicionWarehouses, setCodSuspicionWarehouses] = useState([]);
  const [codSuspicionRegions, setCodSuspicionRegions] = useState([]);
  const [codSuspicionProvinces, setCodSuspicionProvinces] = useState([]);
  const [codSearchFocus, setCodSearchFocus] = useState(null);
  const [isChatOpen, setIsChatOpen] = useState(false);

  const [coreModulesReady, setCoreModulesReady] = useState(false);
  const startupEmail = currentUser?.email;
  const startupIsDevAdmin = currentUser?.isDevAdmin;
  useEffect(() => {
    if (!startupEmail) return undefined;
    let cancelled = false;
    setCoreModulesReady(false);
    void preloadDashboardModules({ email: startupEmail, isDevAdmin: startupIsDevAdmin }).then(() => {
      if (!cancelled) setCoreModulesReady(true);
    });
    return () => { cancelled = true; };
  }, [startupEmail, startupIsDevAdmin]);

  // --- Embed support (Control Tower "Sức khỏe vận hành" tab) -------------
  // When this app is loaded inside an <iframe>, the host page can pass the
  // initial scope via ?scope=spb|spe on the iframe src. This mirrors the
  // host's own SPB/SPE toggle so the two stay in sync on first load without
  // any code changes on the host side.
  //   e.g. https://kas-shopee-performance.vercel.app/?scope=spe
  // If the host later flips its toggle without reloading the iframe, it can
  // instead postMessage into the iframe (see the `message` listener below)
  // — cheaper than mutating iframe.src and re-triggering a full reload.
  const [clientFilter, setClientFilter] = useState(initialView.client);
  // Subtab của tab Lane (Deli performance | % Ca 1); header cần biết để ẩn Client/Xuất CSV khi ở Ca 1.
  const [laneView, setLaneView] = useState('deli');
  const [expandAllHubs] = useState(false);

  // A saved filter does not acknowledge today's/build's client prompt.
  // Embedded scope remains authoritative: the host already chose the client.
  const [clientChoiceToken, setClientChoiceToken] = useState(null);
  const [hostPickedClient, setHostPickedClient] = useState(() =>
    normalizeClientFilter(new URLSearchParams(window.location.search).get('scope')) !== null
  );
  const [introCompletedFor, setIntroCompletedFor] = useState(null);
  const userEmail = currentUser?.email?.trim().toLowerCase();
  const weatherIdentity = React.useRef(userEmail);
  useEffect(() => {
    if (weatherIdentity.current !== userEmail) clearWeatherPreference(sessionStorage);
    weatherIdentity.current = userEmail;
  }, [userEmail]);
  const introVisible = !!userEmail && introCompletedFor !== userEmail;
  const hasPickedClient = hostPickedClient || !userEmail ||
    clientChoiceToken === clientVisitToken(userEmail, __APP_BUILD_ID__) ||
    !needsClientChoice(localStorage, userEmail, __APP_BUILD_ID__);
  useAppUsage(currentUser, activeTab, !introVisible && hasPickedClient);
  // Read once per user at mount: marking on completion must not retroactively change this visit.
  const introSeenToday = useMemo(
    () => !!userEmail && hasSeenIntroToday(localStorage, userEmail),
    [userEmail]
  );
  const introSkipAnytime = Boolean(currentUser?.isDevAdmin) || introSeenToday;
  // The radio stays idle until the first visit to the BXH tab, then keeps playing on every tab.
  const [radioStarted, setRadioStarted] = useState(false);
  useEffect(() => {
    if (activeTab === 'ranking' && !introVisible) setRadioStarted(true);
  }, [activeTab, introVisible]);
  const handleIntroComplete = useCallback(() => {
    if (userEmail) markIntroSeen(localStorage, userEmail);
    setIntroCompletedFor(userEmail);
  }, [userEmail]);

  // Let the host page (Control Tower) update the scope live via postMessage
  // instead of reloading the iframe. Expected shape:
  //   iframeEl.contentWindow.postMessage(
  //     { source: 'control-tower', type: 'set-scope', scope: 'SPE' },
  //     'https://kas-shopee-performance.vercel.app'
  //   )
  useEffect(() => {
    const handleMessage = (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || data.source !== 'control-tower') return;
      if (data.type === 'set-scope') {
        const scope = normalizeClientFilter(data.scope);
        if (scope && scope !== 'ALL') {
          setClientFilter(scope);
          setHostPickedClient(true);
          sessionStorage.setItem('ghn_client_choice', 'true');
        }
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  // Receive the session from the popup-based Google sign-in (see
  // AuthModal.jsx + PopupCallback.jsx). The popup runs on this same origin
  // (it's just a separate top-level window, opened so Google's login page
  // is never inside an iframe), so we only accept messages from our own
  // origin — never '*' — before trusting the session payload.
  useEffect(() => {
    const handleAuthMessage = async (event) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.type !== 'ghn-auth' || !data.session) return;

      const { error } = await supabase.auth.setSession(data.session);
      if (error) {
        console.error('Failed to apply session from popup sign-in:', error);
      }
      // onAuthStateChange (below) picks up the resulting session and sets
      // currentUser — nothing else to do here.
    };
    window.addEventListener('message', handleAuthMessage);
    return () => window.removeEventListener('message', handleAuthMessage);
  }, []);

  const handleClientPick = (key) => {
    setClientFilter(key);
    sessionStorage.setItem('ghn_client_choice', 'true');
    setClientChoiceToken(saveClientChoice(localStorage, userEmail, __APP_BUILD_ID__));
  };

  const [isSummaryOpen, setIsSummaryOpen] = useState(false);
  const [isDataSourceOpen, setIsDataSourceOpen] = useState(false);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);

  // Command palette: Cmd/Ctrl+K từ bất kỳ đâu trong app, trừ khi đang gõ vào
  // 1 input/textarea khác (không cướp phím của ô tìm kiếm khác nếu có).
  useEffect(() => {
    const handleGlobalKeyDown = (e) => {
      if (introVisible) return;
      const isCmdK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
      if (!isCmdK) return;
      e.preventDefault();
      setIsPaletteOpen(prev => !prev);
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [introVisible]);

  // Chọn 1 vùng từ command palette: mở Report 1 (grain hub, nơi Vùng thực sự
  // có tác dụng lọc), thu hẹp bộ lọc Vùng về đúng vùng đó, rồi báo Report1 tự
  // mở rộng + cuộn tới đúng section — cùng cơ chế CustomEvent app đã dùng cho
  // nút "Xuất CSV" ở Header, chỉ khác tên sự kiện.
  const handleJumpToRegion = useCallback((region) => {
    setActiveTab('report1');
    setSelectedRegions([region]);
    requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent('jump-to-region', { detail: { region } }));
    });
  }, [setActiveTab]);

  const handleSelectCodSearchResult = useCallback((target) => {
    if (!target) return;
    setCodSuspicionFilters({
      suspicionType: target.suspicionType || 'ALL',
      warehouse: 'ALL',
      alertLevel: 'ALL',
      searchQuery: target.searchQuery || target.driverId || ''
    });
    setCodSearchFocus({ ...target, requestId: Date.now() });
    setActiveTab('cod-suspicion');
  }, [setActiveTab]);

  const clearCodSearch = useCallback(() => {
    setCodSuspicionFilters(previous => ({ ...previous, searchQuery: '' }));
    setCodSearchFocus(null);
  }, []);

  const [isDarkMode, setIsDarkMode] = useState(() => {
    return localStorage.getItem('ghn_theme') === 'dark';
  });

  useEffect(() => {
    if (isDarkMode) {
      document.body.classList.add('dark-mode');
      localStorage.setItem('ghn_theme', 'dark');
    } else {
      document.body.classList.remove('dark-mode');
      localStorage.setItem('ghn_theme', 'light');
    }
  }, [isDarkMode]);

  const normalizeRows = (rows) => {
    if (!rows) return rows;
    return normalizeDashboardRows(rows);
  };

  const [pickRows, setPickRows] = useState([]);
  const [deliRows, setDeliRows] = useState([]);
  const [ca1Rows, setCa1Rows] = useState([]);
  const [leadtimeRows, setLeadtimeRows] = useState([]);
  const [fdRows, setFdRows] = useState([]);
  // Reverse chỉ có Pick và đọc từ bảng lịch sử riêng, nên chỉ tải khi chọn client này (14 ngày gần nhất).
  const [reverseRows, setReverseRows] = useState(null);
  const [reverseLoadedKey, setReverseLoadedKey] = useState(null);
  const [reverseError, setReverseError] = useState(null);
  const [reverseAttempt, setReverseAttempt] = useState(0);
  const [dataSources, setDataSources] = useState({ pick: 'Chưa tải', deli: 'Chưa tải', ca1: 'Chưa tải', fd: 'Chưa tải' });
  // Sources stay explicit; operational reports start empty, never with mock rows.
  const [leadtimeSource, setLeadtimeSource] = useState('none');
  const [leadtimeSyncedAt, setLeadtimeSyncedAt] = useState(null);

  useEffect(() => {
    if (import.meta.env.DEV) {
      window.__GHN_DEV_INJECT_DATA__ = ({ pick, deli, ca1, reverse, user } = {}) => {
        if (user) setCurrentUser(user);
        if (pick) setPickRows(normalizeRows(pick));
        if (deli) setDeliRows(normalizeRows(deli));
        if (ca1) setCa1Rows(normalizeRows(ca1));
        if (reverse) setReverseRows(normalizeRows(reverse));
      };
    }
    return () => {
      delete window.__GHN_DEV_INJECT_DATA__;
    };
  }, []);

  // Initialize selected regions with all regions
  const allRegions = React.useMemo(() => {
    return Object.values(MIEN_REGIONS).flat();
  }, []);
  // KAS-317: Tỉnh thành / Lane của Chi tiết Vùng/Hub (bảng chi tiết). detailDataset do màn đó báo lên để header biết hiện Lane hay không.
  const [detailScope, setDetailScope] = useState({ provinces: [], lanes: [] });
  const [detailDataset, setDetailDataset] = useState(null);
  const [selectedRegions, setSelectedRegions] = useState(() => {
    if (initialView.regions === null) return allRegions;
    const saved = initialView.regions.filter(r => allRegions.includes(r));
    // Sessions saved before the "HCM - KHL" / "HNO - KHL" / "HCM - CK" / "HNO - CK" / "GXT - …"
    // vùng existed stored the full list explicitly; treat "every region except
    // the new ones" as "Tất cả vùng".
    const NEWER_REGIONS = ['HCM - KHL', 'HNO - KHL', 'HCM - CK', 'HNO - CK', ...Object.values(GXT_REGION_BY_MIEN)];
    const missing = allRegions.filter(r => !saved.includes(r));
    return missing.length > 0 && missing.every(r => NEWER_REGIONS.includes(r)) ? allRegions : saved;
  });

  const allHubTypes = React.useMemo(() => {
    return collectHubTypes([pickRows, deliRows, ca1Rows, fdRows, reverseRows || []]);
  }, [pickRows, deliRows, ca1Rows, fdRows, reverseRows]);

  // Initial state should be all hub types
  const [hubTypeSelection, setHubTypeSelection] = useState(initialView.hubTypes);
  const selectedHubTypes = hubTypeSelection === null ? allHubTypes : hubTypeSelection;
  const setSelectedHubTypes = values => setHubTypeSelection(values.length === allHubTypes.length && allHubTypes.length > 0 ? null : values);
  // null follows all available types; an explicit subset (including []) survives sync.
  const [density, setDensity] = useState(initialView.density);
  useEffect(() => {
    if (hasPickedClient) saveDashboardView(sessionStorage, { client: clientFilter, tab: activeTab, regions: selectedRegions.length === allRegions.length ? null : selectedRegions, hubTypes: hubTypeSelection, density });
  }, [hasPickedClient, clientFilter, activeTab, selectedRegions, allRegions, hubTypeSelection, density]);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [report1FocusTarget, setReport1FocusTarget] = useState(null);

  const handleJumpFromRankingToReport1 = useCallback(({ hubId, hub, region, hubType, metricKey } = {}) => {
    setActiveTab('report1');
    if (region) {
      setSelectedRegions(prev => (prev.includes(region) ? prev : [...prev, region]));
    }
    setReport1FocusTarget({
      hubId,
      hub,
      region,
      hubType,
      metricKey,
      requestId: Date.now()
    });
  }, [setActiveTab]);

  const [syncStatus, setSyncStatus] = useState(() => LOCAL_PREVIEW_USER
    ? { kind: 'default', source: 'Local preview', text: 'Local preview' }
    : { kind: 'loading', source: 'Đang đồng bộ', text: 'Đang tải dữ liệu...' });
  // Each report waits for its own sources. Cached rows stay visible while
  // pending sources without rows render the shared skeleton in their region.
  const [pendingDatasets, setPendingDatasets] = useState(() => pendingReportDatasets(!LOCAL_PREVIEW_USER));
  // Core live data releases the intro before secondary reports finish. A failed
  // attempt also releases it to show the error/retry UI; cache restore does not.
  const [liveSyncSettled, setLiveSyncSettled] = useState(!!LOCAL_PREVIEW_USER);
  const [overviewDataReady, setOverviewDataReady] = useState(!!LOCAL_PREVIEW_USER);
  // Giờ đồng bộ THÀNH CÔNG gần nhất — hiển thị ở Header cho MỌI tab (trước đây
  // chỉ tab Leadtime có "syncedAt" riêng). Không dùng cho việc chặn UI: sync
  // chạy nền, số cũ vẫn hiển thị, không còn full-screen overlay mỗi lần mở app.
  const [lastSyncedAt, setLastSyncedAt] = useState(null);

  // Stale-while-revalidate: see utils/syncCache.js and docs/sync-cache.md.
  // True once a LIVE sync has landed — a late cache read must never overwrite fresher data.
  const liveSyncDoneRef = React.useRef(false);
  // Quiet background retries after a failed sync when today's numbers are already on screen.
  const lastSyncedAtRef = React.useRef(null);
  const quietRetryRef = React.useRef({ count: 0, timer: null });
  const syncFnRef = React.useRef(null);
  // Boundary of the snapshot currently on screen, and the resulting "new data" flag.
  const seenFreshnessRef = React.useRef({});
  const freshnessCheckedAtRef = React.useRef(0);
  const [isDataStale, setIsDataStale] = useState(false);

  const [onlineUsers, setOnlineUsers] = useState([]);

  // Listen for Supabase Authentication State changes. Dev access comes from
  // the RLS-protected role table, never from a client-side email allowlist.
  useEffect(() => {
    if (LOCAL_PREVIEW_USER) {
      setCurrentUser(LOCAL_PREVIEW_USER);
      return undefined;
    }

    let disposed = false;
    let sessionGeneration = 0;
    const applySession = async (session) => {
      if (disposed) return;
      const request = ++sessionGeneration;
      if (session?.user?.email) {
        const email = session.user.email.toLowerCase();
        const allowed = await checkEmailAllowed(email, supabase);
        if (disposed || request !== sessionGeneration) return;
        if (allowed) {
          const { data: roleRow, error: roleError } = await supabase
            .from('app_user_roles')
            .select('role')
            .eq('email', email)
            .maybeSingle();
          if (disposed || request !== sessionGeneration) return;
          const userObj = {
            email,
            name: email.split('@')[0],
            ...getAppPermissions(roleError ? 'user' : roleRow?.role),
            supabaseUser: session.user
          };
          localStorage.setItem('ghn_user', JSON.stringify(userObj));
          setCurrentUser(userObj);
        } else {
          setDeniedEmail(email);
          showToast(`Tài khoản "${email}" chưa nằm trong danh sách được phép truy cập ứng dụng này. Bạn có thể gửi yêu cầu cấp quyền ở màn hình đăng nhập.`, { tone: 'error', title: 'Truy cập bị từ chối', duration: 9000 });
          supabase.auth.signOut();
          localStorage.removeItem('ghn_user');
          setCurrentUser(null);
        }
      } else {
        localStorage.removeItem('ghn_user');
        setCurrentUser(null);
      }
    };

    supabase.auth.getSession().then(({ data: { session } }) => applySession(session));

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => { if (!disposed) void applySession(session); }, 0);
    });

    const refreshRole = () => {
      if (document.visibilityState === 'visible') void supabase.auth.getSession().then(({ data: { session } }) => applySession(session));
    };
    const roleRefreshTimer = window.setInterval(refreshRole, 60000);
    window.addEventListener('focus', refreshRole);
    return () => {
      clearInterval(roleRefreshTimer);
      window.removeEventListener('focus', refreshRole);
      disposed = true;
      subscription.unsubscribe();
    };
  }, [showToast]);

  useEffect(() => {
    if (!currentUser) setIsChatOpen(false);
  }, [currentUser]);

  const handleResetDefaultData = () => {
    setPickRows([]);
    setDeliRows([]);
    setCa1Rows([]);
    setLeadtimeRows([]);
    setFdRows([]);
    setReverseRows(null);
    setReverseLoadedKey(null);
    setReverseError(null);
    setDataSources({ pick: 'Chưa tải', deli: 'Chưa tải', ca1: 'Chưa tải', fd: 'Chưa tải' });
    setLeadtimeSource('none');
    setLeadtimeSyncedAt(null);
    setLastSyncedAt(null);
    setSyncStatus({ kind: 'default', source: 'Chưa tải', text: 'Đã xóa dữ liệu trên phiên này. Tải lại để lấy dữ liệu vận hành.' });
    setPendingDatasets(pendingReportDatasets(false));
    liveSyncDoneRef.current = false;
    void clearSyncSnapshot();
    void overviewMtdLoader.clear();
  };

  // Shared by the live sync and the cache restore so both paint identically.
  const applySupabaseRows = useCallback((res, sourceLabel) => {
    // Whatever produced this snapshot (live sync or cache), it is now the
    // reference the freshness probe compares the DB against.
    seenFreshnessRef.current = fingerprintSnapshot(res);
    setIsDataStale(false);
    setPickRows(normalizeRows(res.pickData));
    setDeliRows(normalizeRows(res.deliData));
    setDataSources(prev => ({
      pick: sourceLabel,
      deli: sourceLabel,
      ca1: res.ca1Data ? sourceLabel : `${prev.ca1.replace(' (chưa cập nhật)', '')} (chưa cập nhật)`,
      fd: res.fdData ? sourceLabel : `${(prev.fd || 'Chưa tải').replace(' (chưa cập nhật)', '')} (chưa cập nhật)`
    }));
    if (res.ca1Data) setCa1Rows(normalizeRows(res.ca1Data));
    if (res.leadtimeData) {
      setLeadtimeRows(res.leadtimeData);
      setLeadtimeSource('supabase');
      setLeadtimeSyncedAt(res.updatedAt || null);
    }
    if (res.fdData) setFdRows(normalizeRows(res.fdData));
  }, []);

  const syncRequestRef = React.useRef(false);
  // "Dữ liệu mới" alert: one tiny row per table, not another full snapshot.
  const checkDataFreshness = useCallback(async () => {
    if (!currentUser || currentUser.localPreview || syncRequestRef.current) return;
    const seen = seenFreshnessRef.current;
    if (!seen || !Object.keys(seen).length) return;
    const now = Date.now();
    if (now - freshnessCheckedAtRef.current < FRESHNESS_MIN_INTERVAL_MS) return;
    freshnessCheckedAtRef.current = now;
    const current = await readFreshnessMarks(supabase, Object.keys(seen));
    if (!syncRequestRef.current) setIsDataStale(hasNewerData(seen, current));
  }, [currentUser]);

  // Check when the user comes back to the tab, and occasionally while they stay.
  useEffect(() => {
    if (!currentUser || currentUser.localPreview) return undefined;
    const check = () => { if (document.visibilityState === 'visible') void checkDataFreshness(); };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    const timer = window.setInterval(check, FRESHNESS_POLL_MS);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.clearInterval(timer);
    };
  }, [currentUser, checkDataFreshness]);

  // A failed sync is not worth a warning when today's numbers (from the cache or an
  // earlier sync this session) are already on screen: stay quiet and retry in the background.
  const failQuietlyIfFreshToday = useCallback((reason) => {
    const synced = lastSyncedAtRef.current;
    if (!synced || !isSameVietnamDay(synced)) return false;
    console.warn('Background data sync failed; keeping the numbers already saved for today.', reason);
    setSyncStatus({ kind: 'cached', source: 'Bộ nhớ đệm', text: 'Đang dùng dữ liệu đã lưu hôm nay; sẽ tự thử cập nhật lại.' });
    const retry = quietRetryRef.current;
    if (retry.count < 3) {
      window.clearTimeout(retry.timer);
      retry.timer = window.setTimeout(() => syncFnRef.current?.(), [60_000, 180_000, 300_000][retry.count]);
      retry.count += 1;
    }
    return true;
  }, []);

  const handleSyncLiveSheet = useCallback(async () => {
    if (LOCAL_PREVIEW_USER) {
      setSyncStatus({ kind: 'default', source: 'Local preview', text: 'Local preview không gọi Supabase hoặc Google Sheet.' });
      return;
    }
    if (syncRequestRef.current) return;
    syncRequestRef.current = true;
    setPendingDatasets(pendingReportDatasets(true));
    setSyncStatus({ kind: 'loading', source: 'Đang đồng bộ', text: 'Đang tải dữ liệu...' });
    try {

    // Primary path: Apps Script pushes the Sheet's tabs into Supabase on a
    // timer (no longer depends on the Sheet being publicly link-shared —
    // see docs/google-sheet-supabase-sync.md).
    const supaRes = await fetchSupabaseSheetSync(undefined, {
      onCoreReady: ({ pickData, deliData, fdData }) => {
        // Overview and Region/Hub share these datasets. Ca1/Leadtime keep
        // loading in parallel without delaying entry to the dashboard.
        setPickRows(normalizeRows(pickData));
        setDeliRows(normalizeRows(deliData));
        if (fdData) setFdRows(normalizeRows(fdData));
        setPendingDatasets(prev => ({ ...prev, pick: false, deli: false, fd: false }));
        setDataSources(prev => ({ ...prev, pick: 'Supabase', deli: 'Supabase', fd: fdData ? 'Supabase' : prev.fd }));
        liveSyncDoneRef.current = true;
        setOverviewDataReady(true);
        setLiveSyncSettled(true);
      }
    });
    if (supaRes.success) {
      applySupabaseRows(supaRes, 'Supabase');
      setOverviewDataReady(true);
      liveSyncDoneRef.current = true;
      window.clearTimeout(quietRetryRef.current.timer);
      quietRetryRef.current.count = 0;
      setSyncStatus({ kind: 'live', source: 'Supabase live', text: 'Đã đồng bộ từ Supabase' });
      setLastSyncedAt(new Date());
      // Persist off the critical path: structured-cloning ~20MB blocks the main thread.
      if (currentUser?.email) window.setTimeout(() => { void saveSyncSnapshot(currentUser.email, supaRes); }, 1500);
      return;
    }

    // Fallback: the old direct-CSV approach, kept for sheets that are still
    // publicly link-shared (e.g. a dev/test sheet set via Data Source Manager).
    const res = await syncAllGoogleSheetTabs('1eZCDlKCrZVZAac6j-kBbKPgEmIQcRlTabAFzsl1zwGA', {
      onCoreReady: ({ pickData, deliData }) => {
        setPendingDatasets(prev => ({ ...prev, pick: false, deli: false }));
        setPickRows(normalizeRows(pickData));
        setDeliRows(normalizeRows(deliData));
        setDataSources(prev => ({ ...prev, pick: 'Google Sheet', deli: 'Google Sheet' }));
        liveSyncDoneRef.current = true;
        setOverviewDataReady(true);
        setLiveSyncSettled(true);
      }
    });

    if (res.success) {
      setOverviewDataReady(true);
      setPickRows(normalizeRows(res.pickData));
      setDeliRows(normalizeRows(res.deliData));
      setDataSources(prev => ({ pick: 'Google Sheet', deli: 'Google Sheet', ca1: res.ca1Data ? 'Google Sheet' : `${prev.ca1.replace(' (chưa cập nhật)', '')} (chưa cập nhật)` }));
      if (res.ca1Data) setCa1Rows(normalizeRows(res.ca1Data));
      setSyncStatus({ kind: 'live', source: 'Google Sheet', text: 'Đã đồng bộ từ Google Sheet' });
      setLastSyncedAt(new Date());
    } else if (!failQuietlyIfFreshToday({ supabase: supaRes.error, googleSheet: res.error })) {
      if (res.error === 'FILE_PRIVATE') {
        if (currentUser && currentUser.isDevAdmin) {
          showToast('Chưa có dữ liệu Supabase (chưa chạy Apps Script sync) và Google Sheet cũng không còn public. Xem docs/google-sheet-supabase-sync.md để cài Apps Script, hoặc dùng "Quản Lý Nguồn Dữ Liệu" để upload CSV thủ công.', { tone: 'warning', title: 'Chưa có dữ liệu live', duration: 9000 });
          setIsDataSourceOpen(true);
        } else {
          showToast('Chưa có dữ liệu live. Vui lòng báo Dev Admin để cài đồng bộ dữ liệu.', { tone: 'warning', duration: 7000 });
        }
      } else {
        // Report the failed fetch without assuming the cause or prior live data.
        const isTimeout = /timeout/i.test(supaRes.error || '') || /timeout/i.test(res.error || '');
        showToast(
          isTimeout
            ? 'Nguồn dữ liệu phản hồi quá chậm. Chưa lấy được dữ liệu mới; kiểm tra nguồn và thử lại.'
            : 'Không đồng bộ được dữ liệu mới từ nguồn (Supabase/Google Sheet). Vui lòng thử lại.',
          { tone: 'warning', title: 'Nguồn dữ liệu đang gặp sự cố', duration: 9000 }
        );
      }
      console.error('Live data sync failed:', { supabase: supaRes.error, googleSheet: res.error });
      setSyncStatus({ kind: 'error', source: 'Đồng bộ lỗi', text: 'Không tải được dữ liệu mới. Nếu có số liệu bên dưới, đó là bản đã lưu từ lần tải trước.' });
    }
    } catch (error) {
      console.error('Unexpected data sync failure:', error);
      if (!failQuietlyIfFreshToday(error)) setSyncStatus({ kind: 'error', source: 'Đồng bộ lỗi', text: 'Không tải được dữ liệu mới. Dữ liệu đã tải trước đó được giữ nguyên; vui lòng thử lại.' });
    } finally {
      syncRequestRef.current = false;
      setPendingDatasets(pendingReportDatasets(false));
      setLiveSyncSettled(true);
    }
  }, [currentUser, showToast, applySupabaseRows, failQuietlyIfFreshToday]);

  useEffect(() => {
    syncFnRef.current = handleSyncLiveSheet;
  }, [handleSyncLiveSheet]);

  useEffect(() => () => window.clearTimeout(quietRetryRef.current.timer), []);

  useEffect(() => {
    lastSyncedAtRef.current = lastSyncedAt;
  }, [lastSyncedAt]);

  // Restore the last good snapshot right away; the live sync (below) then refreshes it.
  useEffect(() => {
    if (LOCAL_PREVIEW_USER || !currentUser?.email) return undefined;
    let cancelled = false;
    (async () => {
      const snapshot = await loadSyncSnapshot(currentUser.email);
      if (cancelled || !snapshot || liveSyncDoneRef.current) return;
      applySupabaseRows(snapshot, 'Bộ nhớ đệm');
      setLastSyncedAt(new Date(snapshot.savedAt));
    })();
    return () => { cancelled = true; };
  }, [currentUser?.email, applySupabaseRows]);

  const autoRefreshBusinessDayRef = React.useRef(null);

  // Load once when the user opens the dashboard, then load once again when the
  // Vietnam reporting day rolls over. The visibility/focus hooks cover a tab
  // left open overnight; the interval is a quiet fallback for an active tab.
  useEffect(() => {
    if (!currentUser?.email) {
      autoRefreshBusinessDayRef.current = null;
      return undefined;
    }

    const refreshForNewBusinessDay = () => {
      const businessDay = getVietnamBusinessDay();
      if (syncRequestRef.current || autoRefreshBusinessDayRef.current === businessDay) return;

      autoRefreshBusinessDayRef.current = businessDay;
      handleSyncLiveSheet();
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refreshForNewBusinessDay();
    };

    refreshForNewBusinessDay();
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshForNewBusinessDay);
    const intervalId = window.setInterval(refreshForNewBusinessDay, 5 * 60 * 1000);

    return () => {
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshForNewBusinessDay);
      window.clearInterval(intervalId);
    };
  }, [currentUser?.email, handleSyncLiveSheet]);

  // Real-time Presence & Access Logging
  useEffect(() => {
    if (!currentUser || currentUser.localPreview) return undefined;

    recordAccess(currentUser.email);

    const room = supabase.channel('online-users', {
      config: {
        presence: {
          key: currentUser.email,
        },
      },
    });

    room.on('presence', { event: 'sync' }, () => {
      const state = room.presenceState();
      const users = [];
      Object.keys(state).forEach((key) => {
        state[key].forEach((pres) => {
          users.push(pres);
        });
      });
      const uniqueUsers = Array.from(new Map(users.map(u => [u.email, u])).values());
      setOnlineUsers(uniqueUsers);
    });

    room.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        await room.track({
          email: currentUser.email,
          name: currentUser.name,
          online_at: new Date().toISOString(),
        });
      }
    });

    return () => {
      supabase.removeChannel(room);
    };
  }, [currentUser]);

  const handleLogout = async () => {
    if (LOCAL_PREVIEW_USER) return;
    clearWeatherPreference(sessionStorage);
    await overviewMtdLoader.clear();
    await clearSyncSnapshot();
    await supabase.auth.signOut();
    localStorage.removeItem('ghn_user');
    liveSyncDoneRef.current = false;
    setIntroCompletedFor(null);
    setLiveSyncSettled(false);
    setOverviewDataReady(false);
    setPendingDatasets(pendingReportDatasets(true));
    setClientChoiceToken(null);
    setReverseRows(null);
    setReverseLoadedKey(null);
    setReverseError(null);
    clearWeeklyCache();
    setCurrentUser(null);
  };

  const isReverse = clientFilter === REVERSE_CLIENT;
  const reverseKey = `${currentUser?.email}:${getVietnamBusinessDay()}:${reverseAttempt}`;
  const reversePending = isReverse && !currentUser?.localPreview && reverseLoadedKey !== reverseKey;
  const retryReverse = () => { clearWeeklyCache(); setReverseAttempt(attempt => attempt + 1); };
  useEffect(() => {
    if (!isReverse || reverseLoadedKey === reverseKey || !currentUser || currentUser.localPreview) return undefined;
    let cancelled = false;
    // Match the Pick/Deli snapshot window: D-14 through D-1 in Vietnam.
    const to = addDays(getVietnamBusinessDay(), -1);
    fetchDailyRangeRows(supabase, 'reverse', addDays(to, -13), to)
      .then(({ rows }) => { if (!cancelled) { setReverseRows(rows); setReverseError(null); setReverseLoadedKey(reverseKey); } })
      .catch(() => {
        if (cancelled) return;
        setReverseError(reverseKey);
        setReverseLoadedKey(reverseKey);
      });
    return () => { cancelled = true; };
  }, [isReverse, reverseLoadedKey, reverseKey, currentUser]);

  // Reverse chỉ có Pick: dòng Deli/FD của SPB-SPE không áp dụng cho client này.
  const activePickRows = isReverse ? (reverseRows || []) : pickRows;
  const activeDeliRows = isReverse ? [] : deliRows;
  const activeFdRows = isReverse ? [] : fdRows;

  // Filter datasets based on selectedRegions and selectedHubTypes
  const filteredPickRows = React.useMemo(() => {
    return filterRowsByScope(activePickRows, selectedRegions, selectedHubTypes);
  }, [activePickRows, selectedRegions, selectedHubTypes]);

  const filteredDeliRows = React.useMemo(() => {
    return filterRowsByScope(activeDeliRows, selectedRegions, selectedHubTypes);
  }, [activeDeliRows, selectedRegions, selectedHubTypes]);

  const filteredCa1Rows = React.useMemo(() => {
    return filterRowsByScope(ca1Rows, selectedRegions, selectedHubTypes, 'vung_giao');
  }, [ca1Rows, selectedRegions, selectedHubTypes]);

  const filteredFdRows = React.useMemo(() => {
    return filterRowsByScope(activeFdRows, selectedRegions, selectedHubTypes);
  }, [activeFdRows, selectedRegions, selectedHubTypes]);

  const scopedPick = filteredPickRows.filter(r => clientFilter === 'ALL' || r.client_name === clientFilter);
  const scopedDeli = filteredDeliRows.filter(r => clientFilter === 'ALL' || r.client_name === clientFilter);
  const scopedFd = filteredFdRows.filter(r => clientFilter === 'ALL' || r.client_name === clientFilter);
  const onCa1 = usesCa1Source(activeTab, laneView);
  const headerRows = onCa1 ? filteredCa1Rows : activeTab === 'report3' ? leadtimeRows : activeTab === 'report-insight' ? [...activePickRows, ...activeDeliRows].filter(r => clientFilter === 'ALL' || r.client_name === clientFilter) : [...scopedPick, ...scopedDeli];
  const allDates = [...new Set(headerRows.map(r => onCa1 ? r.ngay : r.report_date))].filter(Boolean).sort();
  const { d1Date } = groupDatesByWeek(allDates);
  const d1DateFormatted = d1Date ? `${d1Date.slice(8, 10)}/${d1Date.slice(5, 7)}/${d1Date.slice(0, 4)}` : '';

  const fdDates = [...new Set(scopedFd.map(r => r.report_date))].filter(Boolean).sort();
  const { d1Date: fdD1Date } = groupDatesByWeek(fdDates);
  const fdD1DateFormatted = fdD1Date ? `${fdD1Date.slice(8, 10)}/${fdD1Date.slice(5, 7)}/${fdD1Date.slice(0, 4)}` : '';

  const canExport = ['home', 'report1'].includes(activeTab) ? scopedPick.length + scopedDeli.length + scopedFd.length > 0 : onCa1 && filteredCa1Rows.length > 0;
  const compositeCoverage = formatCompositeCoverage({
    opsRows: [...scopedPick, ...scopedDeli],
    fdRows: scopedFd,
    ca1Rows: filteredCa1Rows,
    activeTab: onCa1 ? 'report5' : activeTab
  });
  const exportContext = {
    'Phạm vi Client': onCa1 ? 'Không phân tách Client (nguồn Ca 1)' : clientFilter,
    'Vùng đã chọn': selectedRegions.join(' | ') || 'Không chọn vùng',
    'Loại Hub đã chọn': selectedHubTypes.join(' | ') || 'Không chọn loại Hub',
    'Nguồn': onCa1 ? dataSources.ca1 : `Pickup: ${dataSources.pick}; Deli: ${dataSources.deli}; FD: ${dataSources.fd || 'Chưa tải'}`,
    'Khoảng dữ liệu': compositeCoverage,
    ...(['home', 'report1'].includes(activeTab) && scopedFd.length > 0 ? { 'Khoảng dữ liệu FD': dataCoverage(scopedFd) } : {})
  };
  const resetFilters = () => { setSelectedRegions(allRegions); setHubTypeSelection(null); setDetailScope({ provinces: [], lanes: [] }); };
  const runtimeByModule = {
    guide: { onNavigate: setActiveTab },
    report1: {
      userEmail,
      pickRows: filteredPickRows,
      deliRows: filteredDeliRows,
      fdRows: filteredFdRows,
      clientFilter,
      expandAllHubs,
      selectedRegions,
      selectedHubTypes,
      detailScope,
      onDetailDatasetChange: setDetailDataset,
      isHubTypeFiltered: selectedHubTypes.length < allHubTypes.length,
      emptyFilter: allHubTypes.length > 0 && selectedHubTypes.length === 0 ? 'hubTypes' : (selectedRegions.length === 0 ? 'regions' : null),
      onResetFilters: resetFilters,
      density,
      isFullscreen,
      setIsFullscreen,
      onRetryData: isReverse ? retryReverse : handleSyncLiveSheet,
      sourceError: isReverse && reverseError === reverseKey,
      onOpenSummary: () => setIsSummaryOpen(true),
      focusTarget: report1FocusTarget,
      onClearFocusTarget: () => setReport1FocusTarget(null)
    },
    ranking: {
      onExit: () => setActiveTab('home'),
      pickRows: filteredPickRows,
      deliRows: filteredDeliRows,
      clientFilter,
      selectedRegions,
      selectedHubTypes,
      allHubTypes,
      onJumpToReport1: handleJumpFromRankingToReport1,
      density
    },
    report5: {
      view: laneView,
      onViewChange: setLaneView,
      ca1Rows: filteredCa1Rows,
      selectedHubTypes,
      isHubTypeFiltered: selectedHubTypes.length < allHubTypes.length,
      clientFilter,
      userEmail,
      density,
      isFullscreen,
      setIsFullscreen
    },
    report3: {
      leadtimeRows,
      clientFilter,
      density,
      dataSource: leadtimeSource,
      syncedAt: leadtimeSyncedAt
    },
    'report-insight': {
      pickRows: activePickRows,
      deliRows: activeDeliRows,
      leadtimeRows,
      clientFilter,
      onJumpToRegion: handleJumpToRegion
    },
    'cod-suspicion': {
      filters: codSuspicionFilters,
      onAvailableWarehouses: setCodSuspicionWarehouses,
      onAvailableRegions: setCodSuspicionRegions,
      onAvailableProvinces: setCodSuspicionProvinces,
      onSearchChange: searchQuery => setCodSuspicionFilters(previous => ({ ...previous, searchQuery })),
      canManageResolutions: Boolean(currentUser?.isDevAdmin),
      isDevAdmin: Boolean(currentUser?.isDevAdmin),
      canViewCodAdvanced: Boolean(currentUser?.canViewCodAdvanced),
      role: currentUser?.role || 'user',
      userEmail: currentUser?.email,
      dataEnabled: !currentUser?.localPreview,
      focusTarget: codSearchFocus,
      onFocusTargetHandled: () => setCodSearchFocus(null),
      onClearSearch: clearCodSearch
    },
    'auto-report': { dataEnabled: !currentUser?.localPreview, userEmail },
    'dev-admin': { onlineUsers, currentUser }
  };
  runtimeByModule.home = { ...runtimeByModule.report1, onOpenOps: handleJumpFromRankingToReport1,
    allHubTypes,
    mtdScope: userEmail ? `${userEmail}:${currentUser?.role || 'user'}` : '',
    weatherProps: { selectedRegions, userKey: userEmail || 'anonymous',
      active: Boolean(currentUser && !currentUser.localPreview && !introVisible && hasPickedClient),
      localPreview: Boolean(currentUser?.localPreview) } };
  const sourceRows = { pick: pickRows, deli: deliRows, fd: fdRows, ca1: ca1Rows, leadtime: leadtimeRows, reverse: reverseRows };
  const reportPending = { ...pendingDatasets, reverse: reversePending };
  for (const module of moduleRegistry) {
    const required = module.requiredDatasetsByClient?.[clientFilter] || module.requiredDatasets;
    runtimeByModule[module.id].dataLoading = isReportDataLoading(required, reportPending, sourceRows);
  }
  runtimeByModule.report1.loadingDatasets = runtimeByModule.home.loadingDatasets = Object.fromEntries(
    ['pick', 'deli', 'fd'].map(dataset => [dataset, isReverse
      ? dataset === 'pick' && isReportDataLoading(['reverse'], reportPending, sourceRows)
      : isReportDataLoading([dataset], pendingDatasets, sourceRows)])
  );
  return (
    <RadioProvider started={radioStarted} canManage={Boolean(currentUser?.isDevAdmin)}>
    <div className="app-container" inert={introVisible} aria-hidden={introVisible ? true : undefined}>
      <IconInteractions />
      {/* Authentication Protection Modal */}
      <AuthModal
        isOpen={!currentUser}
        deniedEmail={deniedEmail}
      />

      {/* Mount only after the intro fully exits, so its focus trap cannot compete. */}
      {!introVisible && <ClientSelectModal
        key={userEmail}
        isOpen={!!currentUser && !hasPickedClient}
        onSelect={handleClientPick}
      />}

      {/* Brand intro over the first live data sync of every load (10–15s); skippable. */}
      {introVisible && <BrandSplash key={userEmail} ready={liveSyncSettled && coreModulesReady} canSkip={overviewDataReady} skipAnytime={introSkipAnytime} onComplete={handleIntroComplete} />}

      {/* Command palette — Cmd/Ctrl+K từ bất kỳ đâu */}
      <CommandPalette
        isOpen={isPaletteOpen}
        onClose={() => setIsPaletteOpen(false)}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        clientFilter={clientFilter}
        setClientFilter={setClientFilter}
        onSelectRegion={handleJumpToRegion}
        onSelectCodResult={handleSelectCodSearchResult}
        canSearchCod={Boolean(currentUser && !currentUser.localPreview)}
        currentUser={currentUser}
      />

      {/* Main Layout wrapper for Sidebar + Content */}
      <div className={`app-layout${activeTab === 'ranking' ? ' app-layout-ranking' : ''}`}>
        <Sidebar
          key={currentUser?.email?.trim().toLowerCase() || 'anonymous'}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          currentUser={currentUser}
          onLogout={handleLogout}
          isDarkMode={isDarkMode}
          setIsDarkMode={setIsDarkMode}
          onOpenPalette={() => setIsPaletteOpen(true)}
        />

        {/* Main Content Area (Header + Dashboard) */}
        <div className="app-main">
          {/* Header Navigation & Filter Bar */}
          <Header
            activeTab={activeTab}
            laneView={laneView}
            clientFilter={clientFilter}
            setClientFilter={setClientFilter}
            selectedRegions={selectedRegions}
            setSelectedRegions={setSelectedRegions}
            allHubTypes={allHubTypes}
            selectedHubTypes={selectedHubTypes}
            setSelectedHubTypes={setSelectedHubTypes}
            onResetFilters={resetFilters}
            detailDataset={detailDataset}
            detailScope={detailScope}
            setDetailScope={setDetailScope}
            d1DateFormatted={d1DateFormatted}
            fdD1DateFormatted={['home', 'report1'].includes(activeTab) ? fdD1DateFormatted : ''}
            syncStatus={syncStatus}
            lastSyncedAt={lastSyncedAt}
            onOpenSummary={() => setIsSummaryOpen(true)}
            onOpenPalette={() => setIsPaletteOpen(true)}
            isDarkMode={isDarkMode}
            setIsDarkMode={setIsDarkMode}
            density={density}
            setDensity={setDensity}
            isFullscreen={isFullscreen}
            setIsFullscreen={setIsFullscreen}
            onRetryData={isReverse ? retryReverse : handleSyncLiveSheet}
            isDataStale={isDataStale}
            canExport={canExport}
            exportContext={exportContext}
            codSuspicionFilters={codSuspicionFilters}
            setCodSuspicionFilters={setCodSuspicionFilters}
            codSuspicionWarehouses={codSuspicionWarehouses}
            codSuspicionRegions={codSuspicionRegions}
            codSuspicionProvinces={codSuspicionProvinces}
          />

          {/* Main View Area (Principle 6: Slow In & Slow Out / Tab View Transitions) */}
          <main className="main-content">
              <div>
                {moduleRegistry.find(module => module.id === activeTab)?.requiredDatasets?.length > 0 && syncStatus.kind === 'error' && <div className="report-data-context">
                  <StatusNotice tone="warning">
                    {syncStatus.text} <button type="button" className="nav-btn-sleek" onClick={handleSyncLiveSheet}>Thử lại</button>
                  </StatusNotice>
                </div>}
                <ModuleSurfaceOutlet
                  activeModuleId={activeTab}
                  runtimeByModule={runtimeByModule}
                  currentUser={currentUser}
                  warmModuleIds={currentUser ? ['cod-suspicion', ...(currentUser.isDevAdmin ? ['dev-admin'] : [])] : []}
                  onBackToOverview={() => setActiveTab('home')}
                />
              </div>
          </main>

          {/* Mobile Bottom Navigation Bar */}
          <MobileNavigation activeTab={activeTab} setActiveTab={setActiveTab} currentUser={currentUser}
            onOpenSummary={() => setIsSummaryOpen(true)} onLogout={handleLogout} />

          {/* Executive D-1 vs D-8 Summary Modal */}
          <ExecutiveSummaryModal
            dataLoading={isReportDataLoading(['pick', 'deli'], pendingDatasets, sourceRows)}
            isOpen={isSummaryOpen}
            onClose={() => setIsSummaryOpen(false)}
            pickRows={filteredPickRows}
            deliRows={filteredDeliRows}
            clientFilter={clientFilter}
          />

          {/* Sheet Data Source Manager Modal (Only visible for dev admin) */}
          {currentUser && currentUser.isDevAdmin && (
            <DataSourceManagerModal
              isOpen={isDataSourceOpen}
              onClose={() => setIsDataSourceOpen(false)}
              onUpdatePickData={(rows, source = 'CSV tải lên') => { setPickRows(normalizeRows(rows)); setDataSources(prev => ({ ...prev, pick: source })); }}
              onUpdateDeliData={(rows, source = 'CSV tải lên') => { setDeliRows(normalizeRows(rows)); setDataSources(prev => ({ ...prev, deli: source })); }}
              onUpdateCa1Data={(rows, source = 'CSV tải lên') => { setCa1Rows(normalizeRows(rows)); setDataSources(prev => ({ ...prev, ca1: source })); }}
              onUpdateLeadtimeData={(rows, source = 'csv') => { setLeadtimeRows(rows); setLeadtimeSource(source); setLeadtimeSyncedAt(source === 'supabase' ? rows[0]?.synced_at : null); }}
              onResetDefault={handleResetDefaultData}
            />
          )}
          {currentUser && !currentUser.localPreview && (
            <ChatPanel
              suppressed={activeTab === 'ranking'}
              isOpen={isChatOpen && activeTab !== 'ranking'}
              onOpen={() => setIsChatOpen(true)}
              onClose={() => setIsChatOpen(false)}
              screenContext={{
                // Overview shares the OPS data contract accepted by the chat API.
                activeTab: activeTab === 'home' ? 'report1' : activeTab,
                client: clientFilter,
                regions: selectedRegions,
                hubTypes: hubTypeSelection
              }}
            />
          )}
        </div>
      </div>
      <RadioFloatingLayer activeTab={activeTab} suppressed={introVisible} />
    </div>
    </RadioProvider>
  );
}
