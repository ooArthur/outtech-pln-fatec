import { fireEvent, render } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import Avatar from './Avatar';

jest.mock('~/hooks', () => ({
  useAvatar: () => '',
}));

const user = (avatar: string) =>
  ({ id: 'u1', name: 'Ana', username: 'ana', email: 'a@x', avatar }) as unknown as TUser;

describe('Avatar image error', () => {
  it('reports the failed URL so the app can re-issue a signed avatar', () => {
    const onImageError = jest.fn();
    const { container } = render(
      <Avatar user={user('https://b/s3/a.png?X-Amz-Signature=old')} onImageError={onImageError} />,
    );

    fireEvent.error(container.querySelector('img') as HTMLImageElement);

    expect(onImageError).toHaveBeenCalledWith('https://b/s3/a.png?X-Amz-Signature=old');
  });

  it('tries the image again when the user arrives with a new avatar URL', () => {
    const { container, rerender } = render(
      <Avatar user={user('https://b/s3/a.png?X-Amz-Signature=old')} />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();

    rerender(<Avatar user={user('https://b/s3/a.png?X-Amz-Signature=new')} />);

    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'https://b/s3/a.png?X-Amz-Signature=new',
    );
  });
});
