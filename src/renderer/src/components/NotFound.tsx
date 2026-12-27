import { useNavigation } from '../state/navigation';
import { EmptyState } from './EmptyState';
import { SearchIcon } from './Icons';

export function NotFound({ title, message }: { title: string; message: string }) {
  const { navigate, goBack, canGoBack } = useNavigation();
  return (
    <div className="screen not-found-screen">
      <EmptyState
        icon={<SearchIcon size={30} />}
        eyebrow="Not found"
        title={title}
        description={message}
        actions={
          <>
            <button type="button" className="btn btn--primary btn--lg" onClick={() => navigate({ name: 'home' })}>
              Go to Home
            </button>
            {canGoBack ? (
              <button type="button" className="btn btn--outline btn--lg" onClick={goBack}>
                Go back
              </button>
            ) : null}
          </>
        }
      />
    </div>
  );
}
