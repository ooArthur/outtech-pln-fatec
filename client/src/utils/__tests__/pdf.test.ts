import { paginate } from '../pdf';
import type { PdfFlowItem } from '../pdf';

const items = (...heights: number[]): PdfFlowItem[] => heights.map((height) => ({ height }));

describe('paginate', () => {
  it('coloca itens que cabem todos na mesma página', () => {
    const placed = paginate(items(10, 10, 10), 100);
    expect(placed).toEqual([
      { page: 0, y: 0 },
      { page: 0, y: 10 },
      { page: 0, y: 20 },
    ]);
  });

  it('quebra para nova página quando o item não cabe no espaço restante', () => {
    // página de 100pt: 60 + 60 => o segundo não cabe (60+60>100) => página nova
    const placed = paginate(items(60, 60), 100);
    expect(placed).toEqual([
      { page: 0, y: 0 },
      { page: 1, y: 0 },
    ]);
  });

  it('respeita topPt como início do conteúdo em cada página', () => {
    const placed = paginate(items(30, 90), 100, 10);
    // 1º item em y=10; 2º (30+90>110? cursor=40, 40+90=130>110) => página nova em y=10
    expect(placed).toEqual([
      { page: 0, y: 10 },
      { page: 1, y: 10 },
    ]);
  });

  it('keepWithNext quebra antes se cabeçalho + próximo item não couberem juntos', () => {
    // página 100pt, cursor após 1º item em 70. cabeçalho(20)+corpo(20)=40 não cabe em 30 restante.
    const list: PdfFlowItem[] = [
      { height: 70 },
      { height: 20, keepWithNext: true }, // cabeçalho
      { height: 20 }, // primeira linha do corpo
    ];
    const placed = paginate(list, 100);
    expect(placed[0]).toEqual({ page: 0, y: 0 });
    // cabeçalho não fica órfão: vai para a página seguinte junto do corpo
    expect(placed[1]).toEqual({ page: 1, y: 0 });
    expect(placed[2]).toEqual({ page: 1, y: 20 });
  });

  it('keepWithNext NÃO quebra se cabeçalho + próximo cabem juntos', () => {
    const list: PdfFlowItem[] = [
      { height: 40 },
      { height: 20, keepWithNext: true },
      { height: 20 },
    ];
    const placed = paginate(list, 100);
    expect(placed).toEqual([
      { page: 0, y: 0 },
      { page: 0, y: 40 },
      { page: 0, y: 60 },
    ]);
  });

  it('lista vazia retorna vazio', () => {
    expect(paginate([], 100)).toEqual([]);
  });

  it('item único maior que a página começa numa página (não entra em loop)', () => {
    const placed = paginate(items(150), 100);
    expect(placed).toEqual([{ page: 0, y: 0 }]);
  });

  it('item maior que a página no meio começa em página nova e o seguinte também', () => {
    const placed = paginate(items(50, 150, 10), 100);
    expect(placed).toEqual([
      { page: 0, y: 0 },
      { page: 1, y: 0 }, // 50+150>100 => nova página; 150>100 fica sozinho
      { page: 2, y: 0 }, // cursor após item gigante estourou => próximo em página nova
    ]);
  });
});

import { renderPdfDoc } from '../pdf';
import type { PdfDocModel } from '../pdf';

// Mock do jsPDF: nomes com prefixo "mock" por causa do babel-plugin-jest-hoist.
const mockText = jest.fn();
const mockAddPage = jest.fn();
const mockSave = jest.fn();
const mockSetFont = jest.fn();
const mockSetFontSize = jest.fn();
const mockSetTextColor = jest.fn();
const mockSetDrawColor = jest.fn();
const mockLine = jest.fn();
// splitTextToSize: quebra por \n e por comprimento fixo (cada 40 chars) — suficiente p/ o teste
const mockSplit = jest.fn((text: string) =>
  String(text)
    .split('\n')
    .flatMap((ln) => (ln.length <= 40 ? [ln] : (ln.match(/.{1,40}/g) ?? [ln]))),
);
jest.mock('jspdf', () => ({
  jsPDF: jest.fn().mockImplementation(() => ({
    internal: { pageSize: { getWidth: () => 595.28, getHeight: () => 841.89 } },
    text: mockText,
    addPage: mockAddPage,
    save: mockSave,
    setFont: mockSetFont,
    setFontSize: mockSetFontSize,
    setTextColor: mockSetTextColor,
    setDrawColor: mockSetDrawColor,
    line: mockLine,
    splitTextToSize: mockSplit,
    getTextWidth: () => 10,
  })),
}));

const baseModel = (entries: PdfDocModel['entries']): PdfDocModel => ({ entries });

describe('renderPdfDoc', () => {
  beforeEach(() => {
    [
      mockText,
      mockAddPage,
      mockSave,
      mockSetFont,
      mockSetFontSize,
      mockSetTextColor,
      mockSetDrawColor,
      mockLine,
    ].forEach((m) => m.mockClear());
  });

  it('salva com extensão .pdf e escreve somente o texto do output', () => {
    renderPdfDoc(baseModel([{ text: 'Paris é a capital da França.' }]), 'chat');
    expect(mockSave).toHaveBeenCalledWith('chat.pdf');
    const written = mockText.mock.calls.map((c) => c[0]);
    // nenhum título, data, nome ou modelo — só o corpo da resposta
    expect(written).toEqual(['Paris é a capital da França.']);
  });

  it('desenha um separador entre respostas, mas não antes da primeira', () => {
    renderPdfDoc(baseModel([{ text: 'primeira' }, { text: 'segunda' }]), 'chat');
    expect(mockLine).toHaveBeenCalledTimes(1);
    const written = mockText.mock.calls.map((c) => c[0]);
    expect(written).toEqual(['primeira', 'segunda']);
  });

  it('adiciona páginas quando o conteúdo estoura a página', () => {
    // muitas respostas longas forçam paginação
    const many = Array.from({ length: 60 }, () => ({ text: 'linha '.repeat(40) }));
    renderPdfDoc(baseModel(many), 'chat');
    expect(mockAddPage.mock.calls.length).toBeGreaterThan(0);
    expect(mockSave).toHaveBeenCalledWith('chat.pdf');
  });

  it('não quebra com documento sem mensagens', () => {
    expect(() => renderPdfDoc(baseModel([]), 'vazio')).not.toThrow();
    expect(mockSave).toHaveBeenCalledWith('vazio.pdf');
  });
});
