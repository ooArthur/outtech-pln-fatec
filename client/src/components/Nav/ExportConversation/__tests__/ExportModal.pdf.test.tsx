// ExportModal transitively imports the pdf export hook (src/utils/pdf.ts -> jspdf),
// which requires `TextEncoder`/`TextDecoder` globals that jsdom's default test
// environment does not provide. This is a pre-existing test-infra gap unrelated to
// the pdf option added by this task; mock `~/hooks` so this pure unit test on the
// exported `TYPE_OPTIONS` constant doesn't need to load that chain.
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useExportConversation: () => ({ exportConversation: jest.fn() }),
}));

import { TYPE_OPTIONS } from '../ExportModal';

it('inclui a opção pdf no dropdown de exportação', () => {
  expect(TYPE_OPTIONS).toEqual(expect.arrayContaining([{ value: 'pdf', label: 'pdf (.pdf)' }]));
});
