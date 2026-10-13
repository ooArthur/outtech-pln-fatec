import { jsPDF } from 'jspdf';

/** Uma entrada do documento: o texto de uma resposta do assistente. */
export interface PdfEntry {
  /** Texto puro da resposta. */
  text: string;
}

export interface PdfDocModel {
  entries: PdfEntry[];
}

/** Item atômico de fluxo: nunca é fatiado entre páginas. */
export interface PdfFlowItem {
  height: number;
  /** Mantém este item na mesma página do próximo (evita cabeçalho órfão). */
  keepWithNext?: boolean;
}

export interface PdfPlacedItem {
  page: number;
  y: number;
}

/**
 * Distribui itens de fluxo atômicos em páginas. Cada item recebe a página e a
 * coordenada Y (a partir do topo do conteúdo). Se um item não cabe no espaço
 * restante, começa numa página nova — garantindo que uma linha nunca é cortada.
 * `keepWithNext` força a quebra antes se o item e o próximo não couberem juntos.
 */
export function paginate(
  items: PdfFlowItem[],
  pageContentHeightPt: number,
  topPt = 0,
): PdfPlacedItem[] {
  const placed: PdfPlacedItem[] = [];
  const bottom = topPt + pageContentHeightPt;
  let page = 0;
  let cursor = topPt;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const atPageTop = cursor === topPt;
    let needed = item.height;
    if (item.keepWithNext && i + 1 < items.length) {
      needed += items[i + 1].height;
    }
    // Quebra se não couber — mas nunca quando já estamos no topo (evita loop
    // infinito com itens maiores que a própria página).
    if (!atPageTop && cursor + needed > bottom) {
      page += 1;
      cursor = topPt;
    }
    placed.push({ page, y: cursor });
    cursor += item.height;
  }

  return placed;
}

const MARGIN_PT = 48;
const COLOR_TEXT: [number, number, number] = [17, 24, 39]; // slate-900
const COLOR_RULE: [number, number, number] = [209, 213, 219]; // gray-300

const FONT = 'helvetica';
const SIZE_BODY = 10.5;
const LINE_FACTOR = 1.35;

interface DrawItem extends PdfFlowItem {
  draw: (doc: jsPDF, x: number, y: number) => void;
}

const lineHeight = (fontSize: number) => fontSize * LINE_FACTOR;

/**
 * Gera um PDF de texto nativo (selecionável) a partir do doc model, com
 * paginação que nunca corta linhas e sem ícones/avatares.
 */
export function renderPdfDoc(model: PdfDocModel, filename: string): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  const pageWidthPt = doc.internal.pageSize.getWidth();
  const pageHeightPt = doc.internal.pageSize.getHeight();
  const contentWidth = pageWidthPt - 2 * MARGIN_PT;
  const pageContentHeight = pageHeightPt - 2 * MARGIN_PT;

  const wrap = (text: string, size: number): string[] => {
    doc.setFont(FONT, 'normal');
    doc.setFontSize(size);
    const lines = doc.splitTextToSize(text ?? '', contentWidth);
    return Array.isArray(lines) ? lines : [lines];
  };

  const items: DrawItem[] = [];

  const pushTextLines = (text: string) => {
    const lines = wrap(text, SIZE_BODY);
    const lh = lineHeight(SIZE_BODY);
    lines.forEach((line) => {
      items.push({
        height: lh,
        draw: (d, x, y) => {
          d.setFont(FONT, 'normal');
          d.setFontSize(SIZE_BODY);
          d.setTextColor(...COLOR_TEXT);
          // y é o topo do item; desenha na base da linha
          d.text(line, x, y + SIZE_BODY);
        },
      });
    });
  };

  const pushSpacer = (height: number) => {
    items.push({ height, draw: () => undefined });
  };

  const pushRule = (keepWithNext = true) => {
    items.push({
      height: 8,
      keepWithNext,
      draw: (d, x, y) => {
        d.setDrawColor(...COLOR_RULE);
        d.line(x, y + 4, x + contentWidth, y + 4);
      },
    });
  };

  // Somente o corpo das respostas: separador fino entre uma resposta e outra
  model.entries.forEach((entry, idx) => {
    if (idx > 0) {
      pushSpacer(SIZE_BODY);
      pushRule();
      pushSpacer(SIZE_BODY);
    }
    // Preserva parágrafos: cada bloco separado por linha em branco
    const paragraphs = (entry.text ?? '').replace(/\r\n/g, '\n').split('\n');
    paragraphs.forEach((para) => {
      if (para.trim().length === 0) {
        pushSpacer(lineHeight(SIZE_BODY) / 2);
      } else {
        pushTextLines(para);
      }
    });
  });

  const placed = paginate(items, pageContentHeight, MARGIN_PT);
  let currentPage = 0;
  placed.forEach((pos, i) => {
    while (currentPage < pos.page) {
      doc.addPage();
      currentPage += 1;
    }
    items[i].draw(doc, MARGIN_PT, pos.y);
  });

  doc.save(`${filename}.pdf`);
}
