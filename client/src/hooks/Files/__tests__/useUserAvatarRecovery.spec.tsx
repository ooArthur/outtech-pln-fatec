import { QueryKeys } from 'librechat-data-provider';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import useUserAvatarRecovery, {
  isSignedAvatarUrl,
  resetUserAvatarRecovery,
  USER_AVATAR_RETRY_WINDOW_MS,
} from '../useUserAvatarRecovery';

const signed = 'https://b.s3.amazonaws.com/avatar.png?X-Amz-Date=1&X-Amz-Signature=abc';

let queryClient: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  queryClient = new QueryClient();
  jest.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
  resetUserAvatarRecovery();
  jest.useFakeTimers();
});

afterEach(() => jest.useRealTimers());

it('reacmees signed URLs only', () => {
  expect(isSignedAvatarUrl(signed)).toBe(true);
  expect(isSignedAvatarUrl('https://cdn.example.com/a.png')).toBe(false);
  expect(isSignedAvatarUrl('data:image/svg+xml;base64,AAA')).toBe(false);
  expect(isSignedAvatarUrl(undefined)).toBe(false);
});

it('re-fetches the user once when a signed avatar fails', () => {
  const { result } = renderHook(() => useUserAvatarRecovery(), { wrapper });

  expect(result.current(signed)).toBe(true);
  expect(queryClient.invalidateQueries).toHaveBeenCalledWith([QueryKeys.user]);
});

it('does not loop: a second failure inside the window is ignored, after it retries', () => {
  const { result } = renderHook(() => useUserAvatarRecovery(), { wrapper });

  result.current(signed);
  expect(result.current(`${signed}2`)).toBe(false);
  expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(1);

  jest.advanceTimersByTime(USER_AVATAR_RETRY_WINDOW_MS);
  expect(result.current(`${signed}3`)).toBe(true);
  expect(queryClient.invalidateQueries).toHaveBeenCalledTimes(2);
});

it('leaves unsigned avatars alone', () => {
  const { result } = renderHook(() => useUserAvatarRecovery(), { wrapper });

  expect(result.current('https://cdn.example.com/a.png')).toBe(false);
  expect(queryClient.invalidateQueries).not.toHaveBeenCalled();
});
