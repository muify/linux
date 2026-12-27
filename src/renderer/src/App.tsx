import { useCallback, useEffect, useState } from 'react';
import type { BootstrapData } from '../../shared/api';
import { AppShell } from './AppShell';
import { ActivityProvider } from './state/activity';
import { LibraryProvider } from './state/library';
import { NavigationProvider } from './state/navigation';
import { PlayerProvider } from './state/player';
import { ToastProvider } from './state/toast';
import { UIProvider } from './state/ui';
import { UpdatesProvider } from './state/updates';
import { cleanErrorMessage } from './utils';

function Splash({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  return (
    <div className="splash" role={error ? 'alert' : 'status'} aria-live="polite">
      <div className="splash__card">
        <img className="splash__logo" src="./icons/muify-icon.svg" alt="" width={84} height={84} draggable={false} />
        <p className="splash__brand">Muify</p>
        {error ? (
          <>
            <p className="splash__error">Muify couldn’t open your library.</p>
            <p className="splash__detail">{error}</p>
            <button type="button" className="btn btn--primary" onClick={onRetry}>
              Try again
            </button>
          </>
        ) : (
          <p className="splash__loading">
            <span className="spinner" aria-hidden="true" />
            Warming up your library…
          </p>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const [boot, setBoot] = useState<BootstrapData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    if (!window.muify) {
      setError('The preload bridge is unavailable. Please restart Muify.');
      return;
    }
    window.muify
      .bootstrap()
      .then((data) => setBoot(data))
      .catch((reason: unknown) => setError(cleanErrorMessage(reason, 'Your library data could not be read.')));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (error) return <Splash error={error} onRetry={load} />;
  if (!boot) return <Splash />;

  return (
    <ToastProvider>
      <ActivityProvider initial={boot}>
        <LibraryProvider initial={boot}>
          <PlayerProvider initial={boot.playbackState}>
            <UpdatesProvider initial={boot.updateState}>
              <NavigationProvider>
                <UIProvider>
                  <AppShell />
                </UIProvider>
              </NavigationProvider>
            </UpdatesProvider>
          </PlayerProvider>
        </LibraryProvider>
      </ActivityProvider>
    </ToastProvider>
  );
}
