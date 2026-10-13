import { useCallback } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';

/**
 * At most one re-fetch of the user per window, across every avatar on the page: a broken
 * avatar (object really gone) must not turn into a request loop.
 */
export const USER_AVATAR_RETRY_WINDOW_MS = 60_000;

let lastRefreshAt = Number.NEGATIVE_INFINITY;

/** Test-only: forget the last refresh. */
export function resetUserAvatarRecovery(): void {
  lastRefreshAt = Number.NEGATIVE_INFINITY;
}

/** S3/CloudFront-style signed URL: the only kind a re-fetch can fix. */
export function isSignedAvatarUrl(url: string | undefined): boolean {
  return typeof url === 'string' && /[?&](X-Amz-Signature|Signature)=/.test(url);
}

/**
 * The user's avatar is an S3 presigned URL (120 s) that `GET /api/user` re-signs on every
 * call, but the user query is cached for the whole session. When the avatar `<img>` fails on a
 * signed URL, re-fetch the user once so the next render gets a fresh URL; the caller keeps its
 * own fallback (initials / icon) in the meantime. No file id exists for avatars, so this goes
 * through the endpoint that already authorizes and re-signs it.
 *
 * Returns whether a re-fetch was started.
 */
export default function useUserAvatarRecovery(): (failedSrc?: string) => boolean {
  const queryClient = useQueryClient();
  return useCallback(
    (failedSrc?: string) => {
      if (!isSignedAvatarUrl(failedSrc)) {
        return false;
      }
      const now = Date.now();
      if (now - lastRefreshAt < USER_AVATAR_RETRY_WINDOW_MS) {
        return false;
      }
      lastRefreshAt = now;
      void queryClient.invalidateQueries([QueryKeys.user]);
      return true;
    },
    [queryClient],
  );
}
