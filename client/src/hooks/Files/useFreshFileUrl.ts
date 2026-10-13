import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { TFile } from 'librechat-data-provider';
import {
  fetchFreshFileURL,
  fetchSharedFileURL,
  FRESH_FILE_URL_TTL_MS,
  isDirectDownloadSource,
} from '~/data-provider/Files/queries';
import { useShareContext } from '~/Providers/ShareContext';

/** Identity of a stored file whose signed URL the server can re-issue. */
export type RefreshableFile = Partial<Pick<TFile, 'file_id' | 'user' | 'source'>>;

interface FreshFileUrl {
  /** URL to render; `undefined` while a fresh one is being fetched. */
  src: string | undefined;
  /** Wire to the `<img>` `onError`. */
  onError: () => void;
  /** No usable URL could be obtained; render a placeholder instead. */
  unavailable: boolean;
  /**
   * A URL valid right now, for actions that happen long after render (download).
   * The re-issued URL carries `Content-Disposition: attachment`, so navigating to
   * it downloads the file instead of leaving the page.
   */
  getFreshUrl: () => Promise<string | undefined>;
}

/** Margin so a URL about to expire is not handed to the browser. */
const EXPIRY_MARGIN_MS = 5_000;
const AMZ_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/**
 * True when an S3 presigned URL is already past `X-Amz-Date + X-Amz-Expires`.
 * Anything that is not a parseable presigned URL returns `false` and is left
 * to the `<img>` error path.
 */
export function isExpiredSignedUrl(url: string, now = Date.now()): boolean {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return false;
  }
  const match = AMZ_DATE.exec(params.get('X-Amz-Date') ?? '');
  const expiresIn = Number(params.get('X-Amz-Expires'));
  if (!match || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return false;
  }
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const signedAt = Date.UTC(year, month - 1, day, hour, minute, second);
  return now >= signedAt + expiresIn * 1000 - EXPIRY_MARGIN_MS;
}

/**
 * Keeps a stored image renderable after its signed URL expires.
 *
 * Messages persist the URL issued when the file was saved; with S3 that is a
 * presigned URL valid for minutes, so reopening a conversation later showed
 * nothing. When the file identity is known and its source uses signed URLs,
 * this hook asks the server for a fresh URL — up front when the URL is already
 * expired by its own parameters, otherwise on `<img>` error — at most once per
 * mount. Authorization stays on the server (`fileAccess` by `file_id`).
 *
 * In a shared conversation the viewer is usually not the owner (`fileAccess`
 * answers 403), so the URL comes from the share route instead, which checks the
 * file belongs to the shared branch and to the owner and tenant of the link.
 * Without a `shareId` it never refreshes.
 */
export default function useFreshFileUrl(url: string, file?: RefreshableFile | null): FreshFileUrl {
  const queryClient = useQueryClient();
  const { isSharedConvo = false, shareId = '' } = useShareContext();
  const fileId = file?.file_id ?? '';
  const owner = file?.user ?? '';
  const viaShare = isSharedConvo && shareId !== '';
  const canRefresh =
    fileId !== '' &&
    isDirectDownloadSource(file?.source) &&
    (viaShare || (!isSharedConvo && owner !== ''));
  const queryKey = useMemo(
    () =>
      viaShare ? [QueryKeys.sharedFileURL, shareId, fileId] : [QueryKeys.fileDownloadURL, fileId],
    [viaShare, shareId, fileId],
  );
  const fetchFresh = useCallback(
    () =>
      viaShare
        ? fetchSharedFileURL(queryClient, shareId, fileId)
        : fetchFreshFileURL(queryClient, owner, fileId),
    [viaShare, queryClient, shareId, fileId, owner],
  );

  /** Bumped on every reset and on unmount: a late answer for an older generation is dropped. */
  const generationRef = useRef(0);
  const attemptedRef = useRef(false);

  const readFreshFromCache = useCallback((): string | undefined => {
    if (!canRefresh) {
      return undefined;
    }
    const state = queryClient.getQueryState<string>(queryKey);
    if (!state?.data || Date.now() - state.dataUpdatedAt >= FRESH_FILE_URL_TTL_MS) {
      return undefined;
    }
    return state.data;
  }, [canRefresh, queryKey, queryClient]);

  /** `undefined` means "do not render the persisted URL: fetch a fresh one first". */
  const resolveInitialSrc = useCallback((): string | undefined => {
    const cached = readFreshFromCache();
    if (cached) {
      return cached;
    }
    return canRefresh && isExpiredSignedUrl(url) ? undefined : url;
  }, [canRefresh, readFreshFromCache, url]);

  const [src, setSrc] = useState<string | undefined>(resolveInitialSrc);
  const [unavailable, setUnavailable] = useState(false);

  const refresh = useCallback(
    async (generation: number, failedUrl?: string) => {
      attemptedRef.current = true;
      setSrc(undefined);
      if (failedUrl && queryClient.getQueryData<string>(queryKey) === failedUrl) {
        queryClient.removeQueries(queryKey, { exact: true });
      }
      let fresh: string | undefined;
      try {
        fresh = await fetchFresh();
      } catch {
        fresh = undefined;
      }
      if (generation !== generationRef.current) {
        return;
      }
      if (fresh && fresh !== failedUrl) {
        setSrc(fresh);
      } else {
        setUnavailable(true);
      }
    },
    [fetchFresh, queryKey, queryClient],
  );

  useEffect(() => {
    const generation = ++generationRef.current;
    attemptedRef.current = false;
    setUnavailable(false);
    const initial = resolveInitialSrc();
    setSrc(initial);
    if (initial === undefined) {
      void refresh(generation);
    }
    return () => {
      generationRef.current += 1;
    };
  }, [resolveInitialSrc, refresh]);

  const onError = useCallback(() => {
    if (!canRefresh || attemptedRef.current) {
      setUnavailable(true);
      return;
    }
    void refresh(generationRef.current, src);
  }, [canRefresh, refresh, src]);

  const getFreshUrl = useCallback(async (): Promise<string | undefined> => {
    if (!canRefresh) {
      return src;
    }
    try {
      return await fetchFresh();
    } catch {
      return src;
    }
  }, [canRefresh, fetchFresh, src]);

  return { src, onError, unavailable, getFreshUrl };
}
