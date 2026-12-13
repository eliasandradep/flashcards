/*
 * Gráficos do dashboard em SVG puro (sem bibliotecas, funciona offline).
 *
 * Regras seguidas: barras finas (no máximo 24px) com ponta arredondada de 4px e base reta,
 * 2px de espaço entre segmentos, linhas de 2px, grade em linhas finas e discretas,
 * legenda para 2 ou mais séries, rótulos só nos valores que importam,
 * dica (tooltip) no mouse, no toque e no teclado, e tabela com os dados embaixo de cada gráfico.
 * Textos usam sempre as cores de texto; as cores das séries ficam só nas marcas.
 */
(function (root) {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const INK = '#1f2933';
  const INK_2 = '#5f6b7a';
  const GRID = '#e7e7e7';
  const AXIS = '#c2c2c2';
  const GAP = 2;

  function el(tag, attrs = {}, parent) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (parent) parent.appendChild(node);
    return node;
  }

  function text(parent, x, y, str, attrs = {}) {
    const t = el('text', { x, y, fill: INK_2, 'font-size': 11, ...attrs }, parent);
    t.textContent = str;
    return t;
  }

  /** Escala "limpa": 0, 5, 10, 15… ou 0, 20, 40… */
  function niceScale(max, minTop = 4) {
    const target = Math.max(max, minTop);
    const raw = target / 4;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / pow;
    const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
    const top = Math.ceil(target / step) * step;
    const ticks = [];
    for (let v = 0; v <= top + 1e-9; v += step) ticks.push(Math.round(v));
    return { top, ticks };
  }

  const fmt = (n) => Number(n).toLocaleString('pt-BR');

  /** Barra com ponta arredondada em cima e base reta. */
  function topRounded(x, y, w, h, r = 4) {
    r = Math.min(r, h, w / 2);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }

  /* ---------- Dica (tooltip) única para todos os gráficos ---------- */
  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  // O script carrega no <head>: a dica entra no <body> na primeira vez que aparece
  const mountTip = () => { if (!tip.isConnected) document.body.appendChild(tip); };

  /** rows: [{ color, value, name, line? }] — valor em destaque, nome depois; textContent sempre. */
  function showTip(title, rows, x, y) {
    mountTip();
    tip.replaceChildren();
    const h = document.createElement('div');
    h.className = 'tip-title';
    h.textContent = title;
    tip.appendChild(h);
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = 'tip-row';
      if (r.color) {
        const key = document.createElement('span');
        key.className = 'tip-key' + (r.line ? ' line' : '');
        key.style.background = r.color;
        row.appendChild(key);
      }
      const v = document.createElement('strong');
      v.textContent = r.value;
      row.appendChild(v);
      const n = document.createElement('span');
      n.textContent = ' ' + r.name;
      row.appendChild(n);
      tip.appendChild(row);
    }
    tip.hidden = false;
    const pad = 12;
    const { innerWidth: vw, innerHeight: vh } = window;
    const bw = tip.offsetWidth, bh = tip.offsetHeight;
    let left = x + pad, top = y + pad;
    if (left + bw > vw - 8) left = x - bw - pad;
    if (top + bh > vh - 8) top = y - bh - pad;
    tip.style.left = Math.max(8, left) + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  }
  const hideTip = () => { tip.hidden = true; };
  window.addEventListener('scroll', hideTip, { passive: true });

  /** Liga mouse, toque e teclado a um alvo (o alvo é maior que a marca). */
  function bindHover(target, getContent, onEnter, onLeave) {
    const show = (x, y) => { const c = getContent(); showTip(c.title, c.rows, x, y); if (onEnter) onEnter(); };
    target.addEventListener('pointermove', (e) => show(e.clientX, e.clientY));
    target.addEventListener('pointerdown', (e) => show(e.clientX, e.clientY));
    target.addEventListener('pointerleave', () => { hideTip(); if (onLeave) onLeave(); });
    target.addEventListener('focus', () => {
      const r = target.getBoundingClientRect();
      show(r.left + r.width / 2, r.top);
    });
    target.addEventListener('blur', () => { hideTip(); if (onLeave) onLeave(); });
  }

  /** Redesenha quando a largura do contêiner muda (girar o celular, abrir o menu…). */
  function responsive(container, draw) {
    let lastW = 0;
    const run = () => {
      const w = Math.round(container.clientWidth);
      if (!w || w === lastW) return;
      lastW = w;
      draw(w);
    };
    run();
    if ('ResizeObserver' in window) new ResizeObserver(run).observe(container);
  }

  /* ---------- Colunas (empilhadas ou uma série) ---------- */
  /**
   * data: [{ label, title, values: { [serieKey]: n } }]
   * series: [{ key, name, color }] — de baixo para cima
   * opts: { height, labelIndexes: [i…] (valores escritos no topo), emptyText, ariaLabel, xLabelEvery }
   */
  function columns(container, data, series, opts = {}) {
    const height = opts.height || 220;
    responsive(container, (W) => {
      container.replaceChildren();
      const m = { t: 18, r: 8, b: 26, l: 34 };
      const pw = W - m.l - m.r, ph = height - m.t - m.b;
      const totals = data.map((d) => series.reduce((s, se) => s + (d.values[se.key] || 0), 0));
      const { top, ticks } = niceScale(Math.max(0, ...totals));
      const y = (v) => m.t + ph - (v / top) * ph;
      const svg = el('svg', { width: W, height, viewBox: `0 0 ${W} ${height}`, role: 'group', 'aria-label': opts.ariaLabel || '' }, container);

      for (const t of ticks) {
        el('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), stroke: t === 0 ? AXIS : GRID, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }, svg);
        text(svg, m.l - 6, y(t) + 4, fmt(t), { 'text-anchor': 'end', class: 'tnum' });
      }

      const n = data.length;
      const slot = pw / n;
      const bw = Math.max(2, Math.min(24, slot * 0.62));
      const band = el('rect', { x: 0, y: m.t, width: slot, height: ph, fill: '#eef3f8', opacity: 0, rx: 4 }, svg);
      const marks = el('g', {}, svg);

      data.forEach((d, i) => {
        const x = m.l + i * slot + (slot - bw) / 2;
        let cursor = y(0);
        const nonZero = series.filter((s) => (d.values[s.key] || 0) > 0);
        nonZero.forEach((s, k) => {
          const v = d.values[s.key];
          const h = (v / top) * ph;
          const yTop = cursor - h;
          const bottom = k === 0 ? cursor : cursor - GAP; // espaço de 2px entre segmentos
          const hh = Math.max(1, bottom - yTop);
          if (k === nonZero.length - 1) el('path', { d: topRounded(x, yTop, bw, hh), fill: s.color }, marks);
          else el('rect', { x, y: yTop, width: bw, height: hh, fill: s.color }, marks);
          cursor = yTop;
        });
        if ((opts.labelIndexes || []).includes(i) && totals[i] > 0) {
          text(svg, x + bw / 2, y(totals[i]) - 6, fmt(totals[i]), { 'text-anchor': 'middle', fill: INK, 'font-weight': 600, class: 'tnum' });
        }
      });

      // Rótulos do eixo X (alguns, contados a partir do fim para sempre mostrar o último)
      const every = opts.xLabelEvery || Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 56))));
      // xLabelFrom 'start': conta a partir do primeiro (ex.: previsão, em que "hoje" precisa aparecer)
      const xs = [];
      if (opts.xLabelFrom === 'start') for (let i = 0; i < n; i += every) xs.push(i);
      else for (let i = n - 1; i >= 0; i -= every) xs.push(i);
      for (const i of xs) {
        text(svg, m.l + i * slot + slot / 2, height - 8, data[i].label, { 'text-anchor': 'middle' });
      }

      if (totals.every((t) => t === 0) && opts.emptyText) {
        text(svg, m.l + pw / 2, m.t + ph / 2, opts.emptyText, { 'text-anchor': 'middle', 'font-size': 13 });
      }

      // Alvos de interação: a coluna inteira (bem maior que a barra)
      data.forEach((d, i) => {
        const hit = el('rect', {
          x: m.l + i * slot, y: m.t, width: slot, height: ph, fill: 'transparent', tabindex: 0, class: 'hit',
          'aria-label': `${d.title}: ` + (series.length > 1
            ? series.map((s) => `${fmt(d.values[s.key] || 0)} ${s.name}`).join(', ') + `, total ${fmt(totals[i])}`
            : `${fmt(totals[i])} ${series[0].name}`),
        }, svg);
        bindHover(hit, () => ({
          title: d.title,
          rows: series.length > 1
            ? [...series].reverse().map((s) => ({ color: s.color, value: fmt(d.values[s.key] || 0), name: s.name }))
                .concat([{ value: fmt(totals[i]), name: 'no total' }])
            : [{ color: series[0].color, value: fmt(totals[i]), name: series[0].name }],
        }), () => { band.setAttribute('x', m.l + i * slot); band.setAttribute('opacity', 1); },
        () => band.setAttribute('opacity', 0));
      });
    });
  }

  /* ---------- Linhas com mira (crosshair) ---------- */
  /**
   * data: [{ label, title, values: { [serieKey]: n } }]
   * series: [{ key, name, color }]
   */
  function lines(container, data, series, opts = {}) {
    const height = opts.height || 220;
    responsive(container, (W) => {
      container.replaceChildren();
      const m = { t: 18, r: 104, b: 26, l: 34 };
      if (W < 420) m.r = 16; // celular: sem rótulo na ponta (a legenda e a dica identificam)
      const pw = W - m.l - m.r, ph = height - m.t - m.b;
      const max = Math.max(0, ...data.flatMap((d) => series.map((s) => d.values[s.key] || 0)));
      const { top, ticks } = niceScale(max);
      const n = data.length;
      const x = (i) => m.l + (n === 1 ? pw / 2 : (i / (n - 1)) * pw);
      const y = (v) => m.t + ph - (v / top) * ph;
      const svg = el('svg', { width: W, height, viewBox: `0 0 ${W} ${height}`, role: 'group', 'aria-label': opts.ariaLabel || '' }, container);

      for (const t of ticks) {
        el('line', { x1: m.l, x2: m.l + pw, y1: y(t), y2: y(t), stroke: t === 0 ? AXIS : GRID, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }, svg);
        text(svg, m.l - 6, y(t) + 4, fmt(t), { 'text-anchor': 'end', class: 'tnum' });
      }
      const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 56))));
      for (let i = n - 1; i >= 0; i -= every) text(svg, x(i), height - 8, data[i].label, { 'text-anchor': 'middle' });

      const cross = el('line', { y1: m.t, y2: m.t + ph, stroke: AXIS, 'stroke-width': 1, opacity: 0 }, svg);
      for (const s of series) {
        const dPath = data.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d.values[s.key] || 0).toFixed(1)}`).join('');
        el('path', { d: dPath, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
      }
      // Ponto final com anel da cor do fundo
      const ends = series.map((s) => ({ s, v: data[n - 1].values[s.key] || 0 }));
      for (const e of ends) el('circle', { cx: x(n - 1), cy: y(e.v), r: 4, fill: e.s.color, stroke: '#fff', 'stroke-width': 2 }, svg);
      // Rótulos na ponta só quando há espaço e eles não se encostam
      const ys = ends.map((e) => y(e.v));
      const apart = ys.every((a, i) => ys.every((b, j) => i === j || Math.abs(a - b) >= 16));
      if (m.r > 40 && apart) {
        for (const e of ends) {
          const t = text(svg, x(n - 1) + 10, y(e.v) + 4, '', { fill: INK });
          const v = el('tspan', { 'font-weight': 600 }, t); v.textContent = fmt(e.v);
          const nm = el('tspan', { fill: INK_2 }, t); nm.textContent = ' ' + e.s.name.toLowerCase();
        }
      }

      const hover = series.map((s) => el('circle', { r: 4, fill: s.color, stroke: '#fff', 'stroke-width': 2, opacity: 0 }, svg));
      const overlay = el('rect', {
        x: m.l - 6, y: m.t, width: pw + 12, height: ph, fill: 'transparent', tabindex: 0, class: 'hit',
        'aria-label': (opts.ariaLabel || '') + '. Use as setas para percorrer os dias.',
      }, svg);
      let idx = n - 1;
      const showAt = (i, cx, cy) => {
        idx = Math.max(0, Math.min(n - 1, i));
        const d = data[idx];
        cross.setAttribute('x1', x(idx)); cross.setAttribute('x2', x(idx)); cross.setAttribute('opacity', 1);
        series.forEach((s, k) => {
          hover[k].setAttribute('cx', x(idx)); hover[k].setAttribute('cy', y(d.values[s.key] || 0)); hover[k].setAttribute('opacity', 1);
        });
        const box = svg.getBoundingClientRect();
        showTip(d.title, series.map((s) => ({ color: s.color, line: true, value: fmt(d.values[s.key] || 0), name: s.name.toLowerCase() })),
          cx ?? box.left + x(idx), cy ?? box.top + m.t);
      };
      const hide = () => { hideTip(); cross.setAttribute('opacity', 0); hover.forEach((h) => h.setAttribute('opacity', 0)); };
      const fromPointer = (e) => {
        const box = svg.getBoundingClientRect();
        const px = e.clientX - box.left;
        showAt(n === 1 ? 0 : Math.round(((px - m.l) / pw) * (n - 1)), e.clientX, e.clientY);
      };
      overlay.addEventListener('pointermove', fromPointer);
      overlay.addEventListener('pointerdown', fromPointer);
      overlay.addEventListener('pointerleave', hide);
      overlay.addEventListener('focus', () => showAt(idx));
      overlay.addEventListener('blur', hide);
      overlay.addEventListener('keydown', (e) => {
        const step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
        if (step === undefined) { if (e.key === 'Escape') hide(); return; }
        e.preventDefault();
        showAt(Number.isFinite(step) ? idx + step : step < 0 ? 0 : n - 1);
      });
    });
  }

  /* ---------- Barra segmentada (um todo dividido em partes) ---------- */
  let measureCtx;
  function textWidth(str, font = '600 13px system-ui, -apple-system, "Segoe UI", sans-serif') {
    measureCtx = measureCtx || document.createElement('canvas').getContext('2d');
    measureCtx.font = font;
    return measureCtx.measureText(str).width;
  }

  /**
   * parts: [{ key, name, value, color, ink }]  ink = cor do número dentro do bloco
   * opts.tall: barra alta (28px) com números dentro; senão barra fina (8px) sem texto
   * opts.legend: elemento onde desenhar a legenda (só na barra alta)
   */
  function segmented(container, parts, opts = {}) {
    const total = parts.reduce((s, p) => s + p.value, 0);
    responsive(container, (W) => {
      container.replaceChildren();
      const bar = document.createElement('div');
      bar.className = 'seg-bar ' + (opts.tall ? 'tall' : 'thin');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', (opts.ariaLabel ? opts.ariaLabel + ': ' : '') +
        parts.map((p) => `${p.name} ${fmt(p.value)}`).join(', '));
      container.appendChild(bar);
      const visible = parts.filter((p) => p.value > 0);
      const usable = W - GAP * Math.max(0, visible.length - 1);
      const printed = new Set();
      for (const p of visible) {
        const block = document.createElement('div');
        block.className = 'seg';
        const share = p.value / total;
        block.style.flex = `${p.value} 1 0`;
        block.style.background = p.color;
        if (opts.tall) {
          const label = fmt(p.value);
          if (usable * share >= textWidth(label) + 16) {
            block.textContent = label;
            block.style.color = p.ink || '#fff';
            printed.add(p.key);
          }
          block.tabIndex = 0;
          block.setAttribute('aria-label', `${p.name}: ${fmt(p.value)} (${Math.round(share * 100)}%)`);
          bindHover(block, () => ({
            title: p.name,
            rows: [{ color: p.color, value: fmt(p.value), name: `cartões · ${Math.round(share * 100)}%` }],
          }));
        } else {
          block.title = `${p.name}: ${fmt(p.value)} (${Math.round(share * 100)}%)`;
        }
        bar.appendChild(block);
      }
      if (!total) {
        const empty = document.createElement('div');
        empty.className = 'seg empty';
        bar.appendChild(empty);
      }
      if (opts.legend) {
        opts.legend.replaceChildren();
        for (const p of parts) {
          const item = document.createElement('span');
          item.className = 'legend-item';
          const sw = document.createElement('i');
          sw.className = 'swatch';
          sw.style.background = p.color;
          item.appendChild(sw);
          const name = document.createElement('span');
          // Quem não coube número dentro do bloco mostra o número aqui
          name.textContent = p.name + (printed.has(p.key) ? '' : ` · ${fmt(p.value)}`);
          item.appendChild(name);
          opts.legend.appendChild(item);
        }
      }
    });
  }

  /** Legenda simples em HTML. kind: 'rect' (barras) ou 'line' (linhas). */
  function legend(target, series, kind = 'rect') {
    target.replaceChildren();
    for (const s of series) {
      const item = document.createElement('span');
      item.className = 'legend-item';
      const sw = document.createElement('i');
      sw.className = 'swatch' + (kind === 'line' ? ' line' : '');
      sw.style.background = s.color;
      item.appendChild(sw);
      const name = document.createElement('span');
      name.textContent = s.name;
      item.appendChild(name);
      target.appendChild(item);
    }
  }

  root.FlashCharts = { columns, lines, segmented, legend, hideTip };
})(window);
