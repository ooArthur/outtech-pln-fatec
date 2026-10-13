/**
 * The user's own message icon: an expired signed avatar must trigger a re-fetch of the user
 * and come back as an image once the re-signed URL arrives.
 */
import React from 'react';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { fireEvent, render } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import Icon from '../Icon';
import store from '~/store';

const mockRecover = jest.fn(() => true);
jest.mock('~/hooks/Files/useUserAvatarRecovery', () => ({
  __esModule: true,
  default: () => mockRecover,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('@librechat/client', () => ({
  UserIcon: () => <svg data-testid="user-icon" />,
  useAvatar: () => '',
}));

jest.mock('../MessageEndpointIcon', () => ({
  __esModule: true,
  default: () => null,
}));

const oldUrl = 'https://b.s3.amazonaws.com/avatar.png?X-Amz-Signature=old';
const newUrl = 'https://b.s3.amazonaws.com/avatar.png?X-Amz-Signature=new';

const userWith = (avatar: string) => ({ id: 'u-icon', name: 'Ana', avatar }) as TUser;

/* The Icon reads the user from the Recoil atom (the share route has no AuthContext);
 * a new value re-renders the memoized Icon, as the app does after `GET /api/user`. */
function WithUser({ avatar }: { avatar: string }) {
  const setUser = useSetRecoilState(store.user);
  React.useEffect(() => {
    setUser(userWith(avatar));
  }, [avatar, setUser]);
  return <Icon isCreatedByUser size={30} />;
}

const tree = (avatar: string) => (
  <RecoilRoot initializeState={({ set }) => set(store.user, userWith(oldUrl))}>
    <WithUser avatar={avatar} />
  </RecoilRoot>
);

it('asks for a re-signed avatar on error and shows it when the user updates', () => {
  const { container, rerender } = render(tree(oldUrl));

  fireEvent.error(container.querySelector('img') as HTMLImageElement);

  expect(mockRecover).toHaveBeenCalledWith(oldUrl);
  expect(container.querySelector('img')).toBeNull();

  rerender(tree(newUrl));

  expect(container.querySelector('img')).toHaveAttribute('src', newUrl);
});
