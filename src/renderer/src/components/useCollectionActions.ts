import { useCallback, useMemo, useState } from 'react';
import type { Track } from '../../../shared/types';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useToast } from '../state/toast';
import { useI18n } from '../i18n';
import type { DetailCloudAction, DetailDownloadAction, HeroCloudStatus, HeroDownloadStatus } from './DetailActions';

interface UseCollectionActionsOptions {
  tracks: Track[];
  albumId?: string;
  artistId?: string;
}

export function useCollectionActions({ tracks, albumId, artistId }: UseCollectionActionsOptions): {
  download: DetailDownloadAction;
  cloudAction: DetailCloudAction;
  missingLocalIds: string[];
  missingCloudIds: string[];
} {
  const { t } = useI18n();
  const {
    cloud,
    hasLocalFile,
    downloadMissingTracks,
    requestCloudAlbum,
    requestCloudArtist,
    syncTracksToCloud
  } = useLibrary();
  const { downloadTaskFor, smartStateFor } = useActivity();
  const { navigate } = useNavigation();
  const { toast } = useToast();
  const [submittingCloud, setSubmittingCloud] = useState(false);

  const missingLocalIds = useMemo(
    () => tracks.filter((track) => !hasLocalFile(track)).map((track) => track.id),
    [tracks, hasLocalFile]
  );

  const missingCloudIds = useMemo(
    () => tracks.filter((track) => !track.cloud?.audioAvailable).map((track) => track.id),
    [tracks]
  );

  const isDownloading = useMemo(() => {
    for (const track of tracks) {
      const task = downloadTaskFor(track.id);
      if (task && (task.status === 'downloading' || task.status === 'queued')) return true;
      const smart = smartStateFor(track.id);
      if (smart && (smart.phase === 'searching' || smart.phase === 'downloading' || smart.phase === 'queued')) {
        return true;
      }
      const offline = cloud.offlineDownloads?.[track.id];
      if (offline && (offline.phase === 'downloading' || offline.phase === 'queued')) return true;
    }
    return false;
  }, [tracks, downloadTaskFor, smartStateFor, cloud.offlineDownloads]);

  const allMissingQueuedInCloud = useMemo(() => {
    if (missingCloudIds.length === 0) return false;
    return missingCloudIds.every((id) => {
      const track = tracks.find((item) => item.id === id);
      const status = track?.cloud?.audioStatus;
      return status === 'queued' || status === 'downloading';
    });
  }, [missingCloudIds, tracks]);

  const downloadStatus: HeroDownloadStatus =
    isDownloading ? 'downloading' : tracks.length > 0 && missingLocalIds.length === 0 ? 'downloaded' : 'idle';

  const cloudConnected = Boolean(cloud.enabled && cloud.hasToken);
  const cloudStatus: HeroCloudStatus =
    submittingCloud || (cloudConnected && allMissingQueuedInCloud)
      ? 'syncing'
      : cloudConnected && tracks.length > 0 && missingCloudIds.length === 0
        ? 'synced'
        : 'idle';

  const handleDownload = useCallback(() => {
    if (tracks.length === 0) return;
    if (missingLocalIds.length === 0) {
      toast(t('state.alreadyLocal'), 'info');
      return;
    }
    void downloadMissingTracks(missingLocalIds);
  }, [tracks.length, missingLocalIds, downloadMissingTracks, toast, t]);

  const handleCloudSync = useCallback(() => {
    if (tracks.length === 0 || submittingCloud) return;
    if (!cloudConnected) {
      toast(t('detail.cloudSignInHint'), 'info');
      navigate({ name: 'settings' });
      return;
    }
    if (missingCloudIds.length === 0) {
      toast(t('state.cloudAlreadySynced'), 'info');
      return;
    }
    setSubmittingCloud(true);
    const task = albumId
      ? requestCloudAlbum(albumId)
      : artistId
        ? requestCloudArtist(artistId)
        : syncTracksToCloud(missingCloudIds);
    void task.finally(() => setSubmittingCloud(false));
  }, [
    tracks.length,
    submittingCloud,
    cloudConnected,
    missingCloudIds,
    albumId,
    artistId,
    requestCloudAlbum,
    requestCloudArtist,
    syncTracksToCloud,
    navigate,
    toast,
    t
  ]);

  const download = useMemo<DetailDownloadAction>(
    () => ({
      status: downloadStatus,
      count: missingLocalIds.length > 0 ? missingLocalIds.length : undefined,
      disabled: tracks.length === 0,
      onClick: handleDownload
    }),
    [downloadStatus, missingLocalIds.length, tracks.length, handleDownload]
  );

  const cloudAction = useMemo<DetailCloudAction>(
    () => ({
      status: cloudStatus,
      count: cloudConnected && missingCloudIds.length > 0 ? missingCloudIds.length : undefined,
      disabled: tracks.length === 0,
      label: !cloudConnected ? t('detail.cloudSignIn') : undefined,
      onClick: handleCloudSync
    }),
    [cloudStatus, cloudConnected, missingCloudIds.length, tracks.length, handleCloudSync, t]
  );

  return { download, cloudAction, missingLocalIds, missingCloudIds };
}
