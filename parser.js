/*
 * Lê o conteúdo de texto de um PDF (via pdf.js) e reconstrói as tabelas de
 * duas colunas (Frente / Verso) como flashcards.
 *
 * Estrutura esperada (a do modelo "Flashcards para concursos"):
 *   - título do documento em fonte grande;
 *   - títulos de seção em fonte maior que o corpo ("1. Estrutura das palavras");
 *   - logo abaixo, a linha de cabeçalho da tabela ("Frente — Pergunta | Verso — Resposta");
 *   - linhas da tabela com duas colunas, cujas células podem ter várias linhas;
 *   - notas de rodapé de seção, que atravessam as duas colunas.
 */
(function (root) {
  'use strict';

  const LINE_Y_TOLERANCE = 2;      // itens com |Δy| <= 2pt estão na mesma linha
  const SAME_ROW_FACTOR = 1.7;     // Δy <= corpo * 1.7 → continuação da mesma linha da tabela
  const COLUMN_GAP = 25;           // espaço horizontal que separa duas colunas no cabeçalho

  /** Agrupa os itens de texto de uma página em linhas visuais. */
  function groupLines(items, pageHeight) {
    const footerLimit = pageHeight * 0.06;
    const clean = items
      .filter((it) => it.str && it.str.trim())
      .map((it) => ({
        str: it.str,
        x: it.transform[4],
        y: it.transform[5],
        w: it.width,
        h: it.height || Math.abs(it.transform[3]) || 10,
        font: it.fontName,
      }))
      .filter((it) => it.y > footerLimit); // descarta rodapé

    clean.sort((a, b) => b.y - a.y || a.x - b.x);

    const lines = [];
    for (const it of clean) {
      const line = lines.find((l) => Math.abs(l.y - it.y) <= LINE_Y_TOLERANCE);
      if (line) line.items.push(it);
      else lines.push({ y: it.y, items: [it] });
    }
    for (const l of lines) {
      l.items.sort((a, b) => a.x - b.x);
      l.size = Math.max(...l.items.map((i) => i.h));
      l.x0 = l.items[0].x;
      l.x1 = Math.max(...l.items.map((i) => i.x + i.w));
    }
    lines.sort((a, b) => b.y - a.y);
    return lines;
  }

  /** Junta itens de texto respeitando os espaços. */
  function joinItems(items) {
    let out = '';
    let prevEnd = null;
    for (const it of items) {
      if (prevEnd !== null && it.x - prevEnd > 1 && !out.endsWith(' ') && !it.str.startsWith(' ')) out += ' ';
      out += it.str;
      prevEnd = it.x + it.w;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  /** Divide uma linha em blocos separados por grandes espaços horizontais. */
  function clusters(line) {
    const groups = [];
    let cur = null;
    for (const it of line.items) {
      if (cur && it.x - cur.end <= COLUMN_GAP) {
        cur.items.push(it);
        cur.end = Math.max(cur.end, it.x + it.w);
      } else {
        cur = { x: it.x, end: it.x + it.w, items: [it] };
        groups.push(cur);
      }
    }
    return groups;
  }

  function appendText(base, extra) {
    if (!extra) return base;
    if (!base) return extra;
    return base + ' ' + extra;
  }

  function mode(values) {
    const counts = new Map();
    for (const v of values) {
      const k = Math.round(v * 2) / 2;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    let best = 10, bestN = -1;
    for (const [k, n] of counts) if (n > bestN) { best = k; bestN = n; }
    return best;
  }

  /**
   * pages: [{ width, height, items }] (items = textContent.items do pdf.js)
   * Retorna { title, subtitle, sections: [{ title, headers, cards, notes }] }
   */
  function parsePages(pages) {
    const pageLines = pages.map((p) => ({ width: p.width, lines: groupLines(p.items, p.height) }));
    const all = pageLines.flatMap((p) => p.lines);
    if (!all.length) return { title: '', subtitle: '', sections: [] };

    const body = mode(all.map((l) => l.size));
    const maxSize = Math.max(...all.map((l) => l.size));
    const isBig = (l) => l.size >= body * 1.2;

    const doc = { title: '', subtitle: '', sections: [] };
    let section = null;
    let awaitingHeader = false;
    let boundary = null;      // x que separa a coluna da frente da do verso
    let row = null;           // linha da tabela em construção
    let lastY = null;

    const closeRow = () => {
      if (!row) return;
      if (row.type === 'card') {
        if (row.front && row.back) section.cards.push({ front: row.front, back: row.back });
        else if (row.front || row.back) section.notes.push(row.front || row.back);
      } else if (row.type === 'note') {
        section.notes.push(row.text);
      }
      row = null;
    };

    for (const page of pageLines) {
      lastY = null; // continuação de célula nunca atravessa páginas
      closeRow();
      for (const line of page.lines) {
        const text = joinItems(line.items);

        // Título do documento (maior fonte) – pode se repetir em todas as páginas
        if (line.size >= maxSize - 0.5 && maxSize > body * 1.3) {
          if (!doc.title) doc.title = text;
          continue;
        }

        // Título de seção
        if (isBig(line)) {
          if (section) closeRow();
          section = { title: text, headers: ['Frente', 'Verso'], cards: [], notes: [] };
          doc.sections.push(section);
          awaitingHeader = true;
          lastY = null;
          continue;
        }

        // Texto antes da primeira seção = subtítulo
        if (!section) {
          if (!doc.subtitle) doc.subtitle = text;
          continue;
        }

        const groups = clusters(line);

        // Cabeçalho da tabela
        if (awaitingHeader && groups.length >= 2) {
          section.headers = [joinItems(groups[0].items), joinItems(groups[1].items)];
          boundary = groups[1].x - 3;
          awaitingHeader = false;
          lastY = line.y;
          continue;
        }
        // Repetição do subtítulo do documento no topo das páginas
        if (text === doc.subtitle) continue;
        // Cabeçalho repetido quando a tabela continua em outra página
        if (groups.length >= 2 &&
            joinItems(groups[0].items) === section.headers[0] &&
            joinItems(groups[1].items) === section.headers[1]) {
          lastY = line.y;
          continue;
        }

        const split = boundary ?? page.width * 0.48;
        const continues = row && lastY !== null && lastY - line.y <= body * SAME_ROW_FACTOR;
        const spans = line.x0 < split && line.x1 > split + 10 && groups.length === 1;

        if (continues && row.type === 'note') {
          row.text = appendText(row.text, text);
        } else if (spans) {
          closeRow();
          row = { type: 'note', text };
        } else {
          const left = joinItems(line.items.filter((i) => i.x < split));
          const right = joinItems(line.items.filter((i) => i.x >= split));
          if (continues && row.type === 'card') {
            row.front = appendText(row.front, left);
            row.back = appendText(row.back, right);
          } else {
            closeRow();
            row = { type: 'card', front: left, back: right };
          }
        }
        lastY = line.y;
      }
    }
    if (section) closeRow();

    // Numeração "01." vira metadado; seções sem cartões são descartadas
    let id = 0;
    doc.sections = doc.sections.filter((s) => s.cards.length);
    doc.sections.forEach((s, si) => {
      s.cards = s.cards.map((c) => {
        const m = c.front.match(/^(\d{1,3})[.)]\s+(.*)$/);
        return {
          id: `s${si}c${id++}`,
          num: m ? m[1] : null,
          front: m ? m[2] : c.front,
          back: c.back,
        };
      });
    });
    return doc;
  }

  /** Lê um PDF com pdf.js (objeto pdfjsLib) a partir de um ArrayBuffer/Uint8Array. */
  async function parsePdf(pdfjsLib, data) {
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      pages.push({ width: vp.width, height: vp.height, items: tc.items });
    }
    return parsePages(pages);
  }

  const api = { parsePages, parsePdf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FlashParser = api;
})(typeof window !== 'undefined' ? window : globalThis);
