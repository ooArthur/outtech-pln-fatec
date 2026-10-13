import userSchema from '~/schema/user';
import groupSchema from '~/schema/group';

describe('SCIM schema groundwork', () => {
  it('user schema has active boolean defaulting to true', () => {
    const active = userSchema.path('active');
    expect(active).toBeDefined();
    expect((active as { defaultValue?: boolean }).defaultValue).toBe(true);
  });

  it('group source enum accepts scim', () => {
    const source = groupSchema.path('source') as unknown as { enumValues: string[] };
    expect(source.enumValues).toEqual(expect.arrayContaining(['local', 'entra', 'scim']));
  });
});
