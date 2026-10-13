import {
  ResourceType,
  AccessRoleIds,
  PermissionBits,
  accessRoleToPermBits,
} from '../accessPermissions';

describe('model/endpoint RBAC enums', () => {
  it('exposes model and endpoint resource types', () => {
    expect(ResourceType.MODEL).toBe('model');
    expect(ResourceType.ENDPOINT).toBe('endpoint');
  });

  it('defines viewer/editor/owner access roles for model', () => {
    expect(AccessRoleIds.MODEL_VIEWER).toBe('model_viewer');
    expect(AccessRoleIds.MODEL_EDITOR).toBe('model_editor');
    expect(AccessRoleIds.MODEL_OWNER).toBe('model_owner');
  });

  it('maps model_viewer to VIEW and model_owner to full bits', () => {
    expect(accessRoleToPermBits(AccessRoleIds.MODEL_VIEWER)).toBe(PermissionBits.VIEW);
    expect(accessRoleToPermBits(AccessRoleIds.MODEL_OWNER)).toBe(
      PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE,
    );
  });

  it('maps endpoint_viewer to VIEW', () => {
    expect(accessRoleToPermBits(AccessRoleIds.ENDPOINT_VIEWER)).toBe(PermissionBits.VIEW);
  });
});
