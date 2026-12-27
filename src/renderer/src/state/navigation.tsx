import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Route } from '../../../shared/types';

interface NavigationContextValue {
  route: Route;
  canGoBack: boolean;
  canGoForward: boolean;
  navigate: (route: Route) => void;
  goBack: () => void;
  goForward: () => void;
  scrollToTopSignal: number;
}

interface SearchContextValue {
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  /** Open the Search screen (if needed) and optionally focus the top-bar field. */
  openSearch: (options?: { focus?: boolean; query?: string }) => void;
  focusSearchSignal: number;
}

const NavigationContext = createContext<NavigationContextValue | null>(null);
const SearchContext = createContext<SearchContextValue | null>(null);

export function useNavigation(): NavigationContextValue {
  const value = useContext(NavigationContext);
  if (!value) throw new Error('useNavigation must be used inside NavigationProvider');
  return value;
}

/** Search input state is separate so typing does not re-render navigation consumers. */
export function useSearch(): SearchContextValue {
  const value = useContext(SearchContext);
  if (!value) throw new Error('useSearch must be used inside NavigationProvider');
  return value;
}

interface HistoryState {
  entries: Route[];
  index: number;
}

const MAX_HISTORY = 50;

function sameRoute(a: Route, b: Route): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Titles for top-level screens. Detail screens (playlist, album, artist, mix)
 * set their own document.title once they know the item's name.
 */
function titleForRoute(route: Route): string | null {
  switch (route.name) {
    case 'home':
      return 'Muify';
    case 'search':
      return 'Search • Muify';
    case 'library':
      return 'Your Library • Muify';
    case 'liked':
      return 'Liked Songs • Muify';
    case 'downloads':
      return 'Downloads • Muify';
    case 'archive':
      return 'Internet Archive • Muify';
    case 'archiveSearch':
      return 'Internet Archive • Muify';
    case 'collection':
      return 'Artist collection • Muify';
    case 'settings':
      return 'Settings • Muify';
    default:
      return null;
  }
}

export function NavigationProvider({ children }: { children: ReactNode }) {
  const [history, setHistory] = useState<HistoryState>({ entries: [{ name: 'home' }], index: 0 });
  const [searchQuery, setSearchQuery] = useState('');
  const [focusSearchSignal, setFocusSearchSignal] = useState(0);
  const [scrollToTopSignal, setScrollToTopSignal] = useState(0);
  const historyRef = useRef(history);
  historyRef.current = history;

  const commit = useCallback((next: HistoryState) => {
    historyRef.current = next;
    setHistory(next);
  }, []);

  const navigate = useCallback(
    (route: Route) => {
      const current = historyRef.current;
      const active = current.entries[current.index];
      if (active && sameRoute(active, route)) {
        setScrollToTopSignal((n) => n + 1);
        return;
      }
      let entries = [...current.entries.slice(0, current.index + 1), route];
      if (entries.length > MAX_HISTORY) entries = entries.slice(entries.length - MAX_HISTORY);
      commit({ entries, index: entries.length - 1 });
    },
    [commit]
  );

  const goBack = useCallback(() => {
    const current = historyRef.current;
    if (current.index <= 0) return;
    commit({ ...current, index: current.index - 1 });
    setScrollToTopSignal((n) => n + 1);
  }, [commit]);

  const goForward = useCallback(() => {
    const current = historyRef.current;
    if (current.index >= current.entries.length - 1) return;
    commit({ ...current, index: current.index + 1 });
    setScrollToTopSignal((n) => n + 1);
  }, [commit]);

  const openSearch = useCallback(
    (options?: { focus?: boolean; query?: string }) => {
      if (options?.query !== undefined) setSearchQuery(options.query);
      navigate({ name: 'search' });
      if (options?.focus) setFocusSearchSignal((n) => n + 1);
    },
    [navigate]
  );

  const route = history.entries[history.index];

  useEffect(() => {
    const title = titleForRoute(route);
    if (title !== null) document.title = title;
  }, [route]);

  const navigationValue = useMemo<NavigationContextValue>(
    () => ({
      route,
      canGoBack: history.index > 0,
      canGoForward: history.index < history.entries.length - 1,
      navigate,
      goBack,
      goForward,
      scrollToTopSignal
    }),
    [route, history.index, history.entries.length, navigate, goBack, goForward, scrollToTopSignal]
  );

  const searchValue = useMemo<SearchContextValue>(
    () => ({ searchQuery, setSearchQuery, openSearch, focusSearchSignal }),
    [searchQuery, openSearch, focusSearchSignal]
  );

  return (
    <NavigationContext.Provider value={navigationValue}>
      <SearchContext.Provider value={searchValue}>{children}</SearchContext.Provider>
    </NavigationContext.Provider>
  );
}
