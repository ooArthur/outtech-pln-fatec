import {
  SystemCapabilities,
  isValidCapability,
  CAPABILITY_CATEGORIES,
  CapabilityImplications,
} from './capabilities';

describe('isValidCapability', () => {
  it.each(Object.values(SystemCapabilities))('accepts base capability: %s', (cap) => {
    expect(isValidCapability(cap)).toBe(true);
  });

  it.each(['manage:configs:endpoints', 'read:configs:registration', 'manage:configs:speech'])(
    'accepts section-level capability: %s',
    (cap) => {
      expect(isValidCapability(cap)).toBe(true);
    },
  );

  it.each(['assign:configs:user', 'assign:configs:group', 'assign:configs:role'])(
    'accepts assignment capability: %s',
    (cap) => {
      expect(isValidCapability(cap)).toBe(true);
    },
  );

  it.each([
    '',
    'fake',
    'god:mode',
    'manage:configs:',
    'manage:configs: spaces',
    'manage:configs:a:b',
    'delete:configs:endpoints',
    'assign:configs:admin',
    'assign:configs:',
    'MANAGE:USERS',
    'manage:users:extra',
    'read:configs:end points',
  ])('rejects invalid capability: "%s"', (cap) => {
    expect(isValidCapability(cap)).toBe(false);
  });
});

describe('READ_CONVERSATIONS capability', () => {
  it('exposes the read:conversations value', () => {
    expect(SystemCapabilities.READ_CONVERSATIONS).toBe('read:conversations');
  });
  it('is accepted by the runtime validator', () => {
    expect(isValidCapability('read:conversations')).toBe(true);
  });
  it('appears in a capability category', () => {
    const all = CAPABILITY_CATEGORIES.flatMap((c) => c.capabilities);
    expect(all).toContain(SystemCapabilities.READ_CONVERSATIONS);
  });
});

describe('capabilities de orçamento', () => {
  it('aceita read:budget e manage:budget como capabilities válidas', () => {
    expect(isValidCapability('read:budget')).toBe(true);
    expect(isValidCapability('manage:budget')).toBe(true);
  });

  it('expõe as duas no enum canônico', () => {
    expect(SystemCapabilities.READ_BUDGET).toBe('read:budget');
    expect(SystemCapabilities.MANAGE_BUDGET).toBe('manage:budget');
  });

  it('faz manage:budget implicar read:budget', () => {
    expect(CapabilityImplications[SystemCapabilities.MANAGE_BUDGET]).toContain(
      SystemCapabilities.READ_BUDGET,
    );
  });

  /* Sem isto, quem tem manage: mas não read: escreve o teto e não enxerga o
   * resultado — a tela carrega vazia depois de salvar. */
  it('não implica o contrário', () => {
    expect(CapabilityImplications[SystemCapabilities.READ_BUDGET]).toBeUndefined();
  });
});
