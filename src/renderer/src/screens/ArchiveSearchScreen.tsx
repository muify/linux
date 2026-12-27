import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { ArchiveSearchItem } from '../../../shared/archive';
import { EmptyState } from '../components/EmptyState';
import { CoverArt } from '../components/CoverArt';
import { AlertIcon, ExternalLinkIcon, SearchIcon, ShieldIcon } from '../components/Icons';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useToast } from '../state/toast';
import { cleanErrorMessage } from '../utils';

export function ArchiveSearchScreen({ initialQuery }: { initialQuery?: string }) {
  const { settings } = useLibrary();
  const { navigate } = useNavigation();
  const { toast } = useToast();
  const [query, setQuery] = useState(initialQuery ?? '');
  const [results, setResults] = useState<ArchiveSearchItem[] | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'Internet Archive • Muify';
  }, []);

  const search = async (rawQuery: string, pageNumber: number, append = false) => {
    const q = rawQuery.trim();
    if (q.length < 2) {
      toast('Type at least 2 characters to search the Internet Archive.', 'info');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const items = await window.muify.searchArchive(q, { page: pageNumber, rows: 24 });
      setResults((current) => (append && current ? [...current, ...items] : items));
      setPage(pageNumber);
    } catch (reason) {
      setError(cleanErrorMessage(reason, 'Internet Archive could not be searched right now.'));
      if (!append) setResults([]);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void search(query, 1, false);
  };

  useEffect(() => {
    if (initialQuery && initialQuery.trim().length >= 2) void search(initialQuery, 1, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery]);

  return (
    <div className="screen archive-search-screen">
      <header className="page-head">
        <div>
          <p className="eyebrow">Discover</p>
          <h1 className="page-title">Internet Archive</h1>
          <p className="page-sub">
            Search Creative Commons and public-domain audio from netlabels and open collections. Only releases with a clear
            licence URL are shown by default.
          </p>
        </div>
        <span className="source-status source-status--connected">
          <span className="source-status__dot" aria-hidden="true" />
          {settings.includeRestrictedLicenses ? 'Restricted licences allowed' : 'CC / public domain only'}
        </span>
      </header>

      <form className="archive-search-form" onSubmit={handleSubmit} role="search">
        <SearchIcon size={20} className="picker-search__icon" />
        <input
          className="input"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search netlabels, artists, albums or moods"
          aria-label="Search Internet Archive"
          spellCheck={false}
          data-autofocus
        />
        <button type="submit" className="btn btn--primary" disabled={loading || query.trim().length < 2}>
          {loading ? 'Searching…' : 'Search'}
        </button>
      </form>

      {error ? (
        <div className="settings-callout settings-callout--error" role="alert">
          <span className="settings-callout__icon" aria-hidden="true">
            <AlertIcon size={20} />
          </span>
          <div>
            <strong>Couldn’t search the Internet Archive</strong>
            <p>{error}</p>
          </div>
        </div>
      ) : null}

      {results === null && !loading && !error ? (
        <EmptyState
          icon={<ShieldIcon size={28} />}
          title="Search open music collections"
          description="Find freely licensed releases to stream or download. Try an artist, genre, netlabel or album name."
        />
      ) : null}

      {results !== null && results.length === 0 && !loading ? (
        <EmptyState
          compact
          icon={<SearchIcon size={26} />}
          title={`No releases for “${query.trim()}”`}
          description="Try a broader search, or adjust licence filtering in Settings → Music sources."
        />
      ) : null}

      {results && results.length > 0 ? (
        <>
          <ul className="archive-search-results" aria-label="Internet Archive releases">
            {results.map((item) => (
              <li key={item.identifier} className="archive-search-card">
                <CoverArt kind="album" coverUrl={item.coverUrl} seed={item.identifier} className="archive-search-card__art" alt="" />
                <div className="archive-search-card__body">
                  <strong>{item.title}</strong>
                  <span>
                    {item.creator || 'Unknown creator'}
                    {item.year ? ` · ${item.year}` : ''}
                  </span>
                  <span className="archive-search-card__meta">
                    <span className="source-badge source-badge--archive">{item.licenseLabel}</span>
                    {item.downloads > 0 ? `${item.downloads.toLocaleString()} downloads` : ''}
                  </span>
                </div>
                <div className="archive-search-card__actions">
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    onClick={() => navigate({ name: 'archive', identifier: item.identifier })}
                  >
                    View release
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => void window.muify.openWebUrl(item.pageUrl)}
                    aria-label={`Open ${item.title} on Internet Archive`}
                    title="Open on Internet Archive"
                  >
                    <ExternalLinkIcon size={15} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <div className="archive-search-more">
            <button
              type="button"
              className="btn btn--outline"
              disabled={loading}
              onClick={() => void search(query, page + 1, true)}
            >
              {loading ? 'Loading…' : 'Load more releases'}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
