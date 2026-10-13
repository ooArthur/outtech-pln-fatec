import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';

// Jest's module-factory hoisting only allows out-of-scope references whose
// name starts with `mock` (babel-plugin-jest-hoist).
const mockRenderPdfDoc = jest.fn();
const mockBuildMessageTree = jest.fn();

// Mock leve de ~/utils/pdf: evita puxar jsPDF (que precisa de TextEncoder,
// ausente no jsdom deste projeto). O hook só consome `renderPdfDoc`.
jest.mock('~/utils/pdf', () => ({
  renderPdfDoc: (...args: unknown[]) => mockRenderPdfDoc(...args),
}));
jest.mock('~/hooks/ScreenshotContext', () => ({
  useScreenshot: () => ({
    captureScreenshot: jest.fn(),
    screenshotTargetRef: { current: null },
  }),
}));
jest.mock('~/hooks/Messages/useBuildMessageTree', () => ({
  __esModule: true,
  default: () => mockBuildMessageTree,
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (k: string) => k }));

import useExportConversation from '../useExportConversation';

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

function setup() {
  return renderHook(
    () =>
      useExportConversation({
        conversation: { conversationId: 'c1', title: 'Chat X', model: 'gpt-5' } as never,
        filename: 'Chat X',
        type: 'pdf',
        includeOptions: false,
        exportBranches: false,
        recursive: false,
      }),
    { wrapper },
  );
}

beforeEach(() => {
  mockRenderPdfDoc.mockClear();
  mockBuildMessageTree.mockReset();
});

it('exportPDF envia só o output do assistente, sem título/data/nomes', async () => {
  mockBuildMessageTree.mockResolvedValue([
    { messageId: 'm1', isCreatedByUser: true, sender: 'User', text: 'Qual a capital da França?' },
    { messageId: 'm2', isCreatedByUser: false, sender: 'GPT', model: 'gpt-5', text: 'Paris.' },
  ]);

  const { result } = setup();
  await result.current.exportConversation();

  expect(mockRenderPdfDoc).toHaveBeenCalledTimes(1);
  const [model, filename] = mockRenderPdfDoc.mock.calls[0];
  expect(filename).toBe('Chat X');
  // sem cabeçalho de documento nem metadados
  expect(model.title).toBeUndefined();
  expect(model.exportedAt).toBeUndefined();
  // só a resposta do assistente; o prompt do usuário fica de fora
  expect(model.entries).toEqual([{ text: 'Paris.' }]);
});

it('mensagens do usuário são excluídas mesmo quando há várias respostas', async () => {
  mockBuildMessageTree.mockResolvedValue([
    { messageId: 'm1', isCreatedByUser: true, sender: 'User', text: 'oi' },
    { messageId: 'm2', isCreatedByUser: false, sender: 'GPT', model: 'gpt-5', text: 'olá' },
    { messageId: 'm3', isCreatedByUser: true, sender: 'User', text: 'e aí?' },
    { messageId: 'm4', isCreatedByUser: false, sender: 'GPT', model: 'gpt-5', text: 'tudo bem' },
  ]);

  const { result } = setup();
  await result.current.exportConversation();

  const [model] = mockRenderPdfDoc.mock.calls[0];
  expect(model.entries).toEqual([{ text: 'olá' }, { text: 'tudo bem' }]);
});

it('respostas vazias do assistente são descartadas', async () => {
  mockBuildMessageTree.mockResolvedValue([
    { messageId: 'm1', isCreatedByUser: false, sender: 'GPT', text: '   ' },
    { messageId: 'm2', isCreatedByUser: false, sender: 'GPT', text: 'conteúdo' },
  ]);

  const { result } = setup();
  await result.current.exportConversation();

  const [model] = mockRenderPdfDoc.mock.calls[0];
  expect(model.entries).toEqual([{ text: 'conteúdo' }]);
});
