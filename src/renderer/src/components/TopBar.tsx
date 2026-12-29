import { useEffect, useRef } from 'react';
import { useLibrary } from '../state/library';
import { useNavigation, useSearch } from '../state/navigation';
import { cx } from '../utils';
import { useI18n } from '../i18n';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, FolderPlusIcon, SearchIcon } from './Icons';

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function TopBar() {
  const { t } = useI18n();
  const { route, canGoBack, canGoForward, goBack, goForward, navigate } = useNavigation();
  const { searchQuery, setSearchQuery, focusSearchSignal } = useSearch();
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
          aria-label={t('topbar.goBack')}
          title={t('topbar.goBack')}
        >
          <ChevronLeftIcon size={22} className="rtl-flip" />
        </button>
        <button
          type="button"
          className="round-btn"
          onClick={goForward}
          disabled={!canGoForward}
          aria-label={t('topbar.goForward')}
          title={t('topbar.goForward')}
        >
          <ChevronRightIcon size={22} className="rtl-flip" />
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
          placeholder={t('topbar.placeholder')}
          aria-label={t('topbar.searchAria')}
          title={t('topbar.searchTitle')}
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
            aria-label={t('topbar.clearSearch')}
            title={t('topbar.clearSearch')}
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
          title={t('topbar.addMusicTitle')}
        >
          <FolderPlusIcon size={18} />
          <span>{isAddingFolder ? t('common.opening') : t('nav.addMusic')}</span>
        </button>
        <button
          type="button"
          className={cx('avatar-btn', route.name === 'settings' && 'is-active')}
          onClick={() => navigate({ name: 'settings' })}
          aria-label={t('topbar.openSettings')}
          aria-current={route.name === 'settings' ? 'page' : undefined}
          title={t('topbar.settingsTitle')}
        >
          <img src="./icons/muify-icon-64.png" alt="" width={34} height={34} draggable={false} />
        </button>
      </div>
    </header>
  );
}
