import { useEffect, useRef } from 'react';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { cx } from '../utils';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, FolderPlusIcon, SearchIcon } from './Icons';

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function TopBar() {
  const {
    route,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    navigate,
    searchQuery,
    setSearchQuery,
    focusSearchSignal
  } = useNavigation();
  const { addFolders, isAddingFolder, addRecentSearch } = useLibrary();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusSearchSignal > 0) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [focusSearchSignal]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const modifier = event.ctrlKey || event.metaKey;
      const isFindShortcut = modifier && !event.altKey && event.key.toLowerCase() === 'k';
      const isSlashShortcut = event.key === '/' && !modifier && !event.altKey;
      if (!isFindShortcut && !isSlashShortcut) return;
      if (isTypingTarget(event.target)) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const handleQueryChange = (value: string) => {
    setSearchQuery(value);
    if (route.name !== 'search') navigate({ name: 'search' });
  };

  return (
    <header className="topbar">
      <div className="topbar__nav">
        <button
          type="button"
          className="round-btn"
          onClick={goBack}
          disabled={!canGoBack}
          aria-label="Go back"
          title="Go back"
        >
          <ChevronLeftIcon size={22} />
        </button>
        <button
          type="button"
          className="round-btn"
          onClick={goForward}
          disabled={!canGoForward}
          aria-label="Go forward"
          title="Go forward"
        >
          <ChevronRightIcon size={22} />
        </button>
      </div>

      <div className={cx('searchbox', route.name === 'search' && 'searchbox--active')} role="search">
        <SearchIcon size={20} className="searchbox__icon" />
        <input
          ref={inputRef}
          className="searchbox__input"
          type="text"
          inputMode="search"
          value={searchQuery}
          onChange={(event) => handleQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              if (searchQuery.length > 0) setSearchQuery('');
              else event.currentTarget.blur();
            } else if (event.key === 'Enter') {
              const q = searchQuery.trim();
              if (q.length >= 2) void addRecentSearch(q);
            }
          }}
          placeholder="What do you want to play?"
          aria-label="Search your library"
          title="Search (press / or Ctrl+K)"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {searchQuery.length > 0 ? (
          <button
            type="button"
            className="searchbox__clear"
            onClick={() => {
              setSearchQuery('');
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            title="Clear search"
          >
            <CloseIcon size={16} />
          </button>
        ) : (
          <kbd className="searchbox__kbd" aria-hidden="true">
            /
          </kbd>
        )}
      </div>

      <div className="topbar__actions">
        <button
          type="button"
          className="btn btn--topbar topbar__add"
          onClick={() => {
            if (!isAddingFolder) void addFolders();
          }}
          disabled={isAddingFolder}
          title="Add a music folder — or drop one anywhere in this window"
        >
          <FolderPlusIcon size={18} />
          <span>{isAddingFolder ? 'Opening…' : 'Add music'}</span>
        </button>
        <button
          type="button"
          className={cx('avatar-btn', route.name === 'settings' && 'is-active')}
          onClick={() => navigate({ name: 'settings' })}
          aria-label="Open Settings"
          aria-current={route.name === 'settings' ? 'page' : undefined}
          title="Settings and updates"
        >
          <img src="./icons/muify-icon-64.png" alt="" width={34} height={34} draggable={false} />
        </button>
      </div>
    </header>
  );
}
