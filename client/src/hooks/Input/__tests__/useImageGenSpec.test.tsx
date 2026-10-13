import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import type { TConversation, TModelSpec } from 'librechat-data-provider';
import useImageGenSpec from '../useImageGenSpec';
import store from '~/store';

/**
 * Tests for useImageGenSpec — the hook driving the "Criar imagem" shortcut.
 *
 * Desired behaviors:
 * - imageGenSpec resolves only when a spec has imageGen === true
 * - Activating selects the imageGen spec and remembers the previous selection
 * - Deactivating restores the previous spec (or endpoint/model)
 * - Deactivating without a stored previous selection falls back to the default spec
 */

const mockOnSelectSpec = jest.fn();
const mockOnSelectEndpoint = jest.fn();
let mockConversation: Partial<TConversation> | null = null;
let mockSpecs: TModelSpec[] = [];

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { modelSpecs: { list: mockSpecs } } }),
  useGetEndpointsQuery: () => ({ data: {} }),
}));

jest.mock('~/Providers', () => ({
  useAssistantsMapContext: () => undefined,
}));

jest.mock('~/hooks', () => ({
  useGetConversation: () => () => mockConversation,
  useNewConvo: () => ({ newConversation: jest.fn() }),
}));

jest.mock('~/hooks/useLocalStorageAlt', () => jest.fn(() => [false, jest.fn()]));

jest.mock('../useSelectMention', () =>
  jest.fn(() => ({
    onSelectSpec: mockOnSelectSpec,
    onSelectEndpoint: mockOnSelectEndpoint,
  })),
);

const makeSpec = (name: string, extra: Partial<TModelSpec> = {}): TModelSpec =>
  ({
    name,
    label: name,
    preset: { endpoint: 'agents', agent_id: `agent_${name}` },
    ...extra,
  }) as TModelSpec;

/** Renders the hook plus a recoil setter so tests can drive the active spec. */
const setup = (activeSpecName?: string | null) => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot
      initializeState={({ set }) => {
        if (activeSpecName !== undefined) {
          set(store.conversationByIndex(0), { spec: activeSpecName } as TConversation);
        }
      }}
    >
      {children}
    </RecoilRoot>
  );
  return renderHook(
    () => ({
      hook: useImageGenSpec(),
      setConvo: useSetRecoilState(store.conversationByIndex(0)),
    }),
    { wrapper },
  );
};

describe('useImageGenSpec', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConversation = null;
    mockSpecs = [];
  });

  it('resolves no spec when none is flagged with imageGen', () => {
    mockSpecs = [makeSpec('fable'), makeSpec('gpt')];
    const { result } = setup();
    expect(result.current.hook.imageGenSpec).toBeUndefined();
    act(() => result.current.hook.toggle());
    expect(mockOnSelectSpec).not.toHaveBeenCalled();
  });

  it('resolves the spec flagged imageGen and reports inactive by default', () => {
    mockSpecs = [makeSpec('fable'), makeSpec('nano-banana', { imageGen: true })];
    const { result } = setup('fable');
    expect(result.current.hook.imageGenSpec?.name).toBe('nano-banana');
    expect(result.current.hook.isActive).toBe(false);
  });

  it('is active when the conversation spec matches the imageGen spec', () => {
    mockSpecs = [makeSpec('nano-banana', { imageGen: true })];
    const { result } = setup('nano-banana');
    expect(result.current.hook.isActive).toBe(true);
  });

  it('activates by selecting the imageGen spec', () => {
    mockSpecs = [makeSpec('fable'), makeSpec('nano-banana', { imageGen: true })];
    mockConversation = { spec: 'fable' };
    const { result } = setup('fable');

    act(() => result.current.hook.toggle());

    expect(mockOnSelectSpec).toHaveBeenCalledWith(expect.objectContaining({ name: 'nano-banana' }));
  });

  it('restores the previous spec when deactivating', () => {
    mockSpecs = [makeSpec('fable'), makeSpec('nano-banana', { imageGen: true })];
    mockConversation = { spec: 'fable' };
    const { result } = setup('fable');

    // Activate: stores previous ('fable') and selects nano-banana
    act(() => result.current.hook.toggle());
    expect(mockOnSelectSpec).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'nano-banana' }),
    );

    // Simulate the selection landing: conversation is now on the imageGen spec
    act(() => result.current.setConvo({ spec: 'nano-banana' } as TConversation));
    mockConversation = { spec: 'nano-banana' };
    expect(result.current.hook.isActive).toBe(true);

    // Deactivate: restores the remembered previous spec
    act(() => result.current.hook.toggle());
    expect(mockOnSelectSpec).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'fable' }));
  });

  it('restores the previous endpoint/model when no spec was active before', () => {
    mockSpecs = [makeSpec('nano-banana', { imageGen: true })];
    mockConversation = {
      endpoint: 'AiHub Bedrock',
      model: 'fable-5',
    } as unknown as Partial<TConversation>;
    const { result } = setup(null);

    act(() => result.current.hook.toggle());
    expect(mockOnSelectSpec).toHaveBeenCalledWith(expect.objectContaining({ name: 'nano-banana' }));

    act(() => result.current.setConvo({ spec: 'nano-banana' } as TConversation));
    mockConversation = { spec: 'nano-banana' };

    act(() => result.current.hook.toggle());
    expect(mockOnSelectEndpoint).toHaveBeenCalledWith('AiHub Bedrock', {
      model: 'fable-5',
      agent_id: undefined,
      assistant_id: undefined,
    });
  });

  it('falls back to the default spec when deactivating without a stored previous', () => {
    mockSpecs = [makeSpec('fable', { default: true }), makeSpec('nano-banana', { imageGen: true })];
    mockConversation = { spec: 'nano-banana' };
    const { result } = setup('nano-banana');

    act(() => result.current.hook.toggle());

    expect(mockOnSelectSpec).toHaveBeenCalledWith(expect.objectContaining({ name: 'fable' }));
  });
});
