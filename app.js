/* Flashcards para concursos – interface (depende do pdf.js e do parser.js) */
(function () {
  'use strict';

  pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  // Celular/tablet: sem mouse, sem arrastar arquivos, sem teclado físico (em geral)
  const isTouch = () => matchMedia('(hover: none), (pointer: coarse)').matches;

  // Usuário logado (cookie definido pelo servidor no login). Aberto direto do disco, não há usuário.
  const USER = decodeURIComponent((document.cookie.match(/(?:^|;\s*)fc_user=([^;]*)/) || [])[1] || '');
  const LEGACY_KEY = 'flashcards.v1';
  // Cada usuário tem os próprios dados, mesmo dividindo o aparelho
  const STORE_KEY = USER ? `${LEGACY_KEY}:${USER.toLowerCase()}` : LEGACY_KEY;
  if (USER && !localStorage.getItem(STORE_KEY) && localStorage.getItem(LEGACY_KEY)) {
    // Dados de antes do login passam para o primeiro usuário que entrar neste aparelho
    localStorage.setItem(STORE_KEY, localStorage.getItem(LEGACY_KEY));
    localStorage.removeItem(LEGACY_KEY);
  }
  const RATINGS = {
    facil: { label: 'Fácil', hint: 'respondeu sem hesitar', cls: 'easy', key: '1' },
    medio: { label: 'Médio', hint: 'acertou com dúvidas', cls: 'medium', key: '2' },
    dificil: { label: 'Difícil', hint: 'errou ou não respondeu', cls: 'hard', key: '3' },
  };
  const LEVELS = {
    concurso: { label: 'concurso', child: 'disciplina', placeholder: 'Ex.: TJ-SP Escrevente' },
    disciplina: { label: 'disciplina', child: 'assunto', placeholder: 'Ex.: Língua Portuguesa' },
    assunto: { label: 'assunto', child: null, placeholder: 'Ex.: Morfologia' },
  };
  const PLAN_RE = /revis[aã]o\s+espa[çc]ada/i;

  const app = document.getElementById('app');
  const sidebar = document.getElementById('sidebar');
  const crumbs = document.getElementById('crumbs');
  const fileInput = document.getElementById('file-input');

  /* =================== Dados =================== */
  // db = { concursos: [{ id, nome, disciplinas: [{ id, nome, assuntos: [{ id, nome, decks: [deckId] }] }] }],
  //        decks: { [deckId]: deck }, ui: { expanded: [ids] } }
  function loadDb() {
    let data;
    try { data = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { data = {}; }
    data.decks = data.decks || {};
    data.ui = data.ui || { expanded: [] };
    if (!data.concursos) {
      data.concursos = [];
      // Migração da versão anterior (baralhos soltos, sem concurso)
      const loose = Object.keys(data.decks);
      if (loose.length) {
        const assunto = { id: uid(), nome: 'Importados', decks: loose };
        const disc = { id: uid(), nome: 'Geral', assuntos: [assunto] };
        data.concursos.push({ id: uid(), nome: 'Meus estudos', disciplinas: [disc] });
      }
    }
    return data;
  }
  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

  const db = loadDb();
  const persist = () => localStorage.setItem(STORE_KEY, JSON.stringify(db));
  const expanded = new Set(db.ui.expanded);
  const saveExpanded = () => { db.ui.expanded = [...expanded]; persist(); };

  /** Localiza um nó da árvore pelo id. */
  function locate(id) {
    for (const c of db.concursos) {
      if (c.id === id) return { kind: 'concurso', node: c, concurso: c };
      for (const d of c.disciplinas) {
        if (d.id === id) return { kind: 'disciplina', node: d, concurso: c, disciplina: d };
        for (const a of d.assuntos) {
          if (a.id === id) return { kind: 'assunto', node: a, concurso: c, disciplina: d, assunto: a };
        }
      }
    }
    return null;
  }
  function locateDeck(deckId) {
    for (const c of db.concursos) for (const d of c.disciplinas) for (const a of d.assuntos) {
      if (a.decks.includes(deckId)) return { concurso: c, disciplina: d, assunto: a };
    }
    return null;
  }
  const childrenOf = (kind, node) =>
    kind === 'concurso' ? node.disciplinas : kind === 'disciplina' ? node.assuntos : null;

  function decksOfNode(kind, node) {
    if (kind === 'assunto') return node.decks;
    return childrenOf(kind, node).flatMap((ch) => decksOfNode(LEVELS[kind].child, ch));
  }
  const cardCount = (deckIds) => deckIds.reduce((n, id) => {
    const d = db.decks[id];
    return n + (d ? studySections(d).reduce((t, s) => t + s.cards.length, 0) : 0);
  }, 0);

  /* =================== Utilidades =================== */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const today = () => new Date().toISOString().slice(0, 10);
  const addDays = (iso, n) => {
    const d = new Date(iso + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const fmtDate = (iso) => new Date(iso + 'T12:00:00')
    .toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;

  const studySections = (deck) => deck.sections.filter((s) => !PLAN_RE.test(s.title));
  const planSection = (deck) => deck.sections.find((s) => PLAN_RE.test(s.title));

  function sectionStats(deck, section) {
    const st = { facil: 0, medio: 0, dificil: 0, novo: 0 };
    for (const c of section.cards) st[deck.ratings[c.id]?.r || 'novo']++;
    return st;
  }

  /* =================== Estado da interface =================== */
  const ui = {
    view: 'home',        // home | assunto | deck | study | table
    assuntoId: null,
    deckId: null,
    editing: null,       // { mode: 'new'|'rename', kind, id?, parentId? }
    message: null,       // { text, error }
  };
  let session = null;

  function go(view, opts = {}) {
    Object.assign(ui, { view, message: null }, opts);
    if (view !== 'study') session = null;
    document.body.classList.remove('sidebar-open');
    render();
    window.scrollTo(0, 0);
  }

  function render() {
    // Se o item aberto foi excluído, volta ao início
    if (ui.assuntoId && !locate(ui.assuntoId)) Object.assign(ui, { view: 'home', assuntoId: null, deckId: null });
    if (ui.deckId && !db.decks[ui.deckId] && ui.view !== 'assunto' && ui.view !== 'home') ui.view = 'assunto';
    renderSidebar();
    renderCrumbs();
    if (ui.view === 'assunto') renderAssunto();
    else if (ui.view === 'deck') renderDeck();
    else if (ui.view === 'table') renderTable();
    else if (ui.view === 'study') renderCard();
    else renderHome();
  }

  /* =================== Menu lateral =================== */
  function renderSidebar() {
    const ed = ui.editing;
    const input = (value, kind) =>
      `<input type="text" class="tree-input" value="${esc(value)}" placeholder="${esc(LEVELS[kind].placeholder)}" maxlength="80">`;

    const nodeHtml = (kind, node, level) => {
      const lv = LEVELS[kind];
      const isOpen = expanded.has(node.id);
      const renaming = ed && ed.mode === 'rename' && ed.id === node.id;
      const kids = childrenOf(kind, node);
      const count = kind === 'assunto' ? cardCount(node.decks) : null;
      const active = kind === 'assunto' && ui.assuntoId === node.id;

      // Disciplinas podem ser arrastadas para mudar a ordem (quando há mais de uma no concurso)
      const parent = kind === 'disciplina' ? locate(node.id).concurso : null;
      const sortable = parent && parent.disciplinas.length > 1 && !renaming;

      let html = `<div class="node lvl${level} ${isOpen ? 'open' : ''} ${active ? 'active' : ''}">`;
      if (sortable) {
        const pos = parent.disciplinas.indexOf(node) + 1;
        html += `<button class="drag-handle" data-drag="${node.id}" type="button"
          title="Arraste para mudar a ordem (ou use as setas ↑ ↓)"
          aria-label="Mudar a ordem de ${esc(node.nome)}, posição ${pos} de ${parent.disciplinas.length}. Use as setas para cima e para baixo.">⠿</button>`;
      }
      html += kids
        ? `<button class="toggle" data-action="toggle" data-id="${node.id}" type="button" aria-label="Expandir">▶</button>`
        : '<span class="toggle"></span>';
      if (renaming) html += input(node.nome, kind);
      else {
        html += `<button class="name" data-action="${kind === 'assunto' ? 'open-assunto' : 'toggle'}" data-id="${node.id}" type="button" title="${esc(node.nome)}">${esc(node.nome)}</button>`;
        if (count) html += `<span class="badge">${count}</span>`;
        html += '<span class="tools">';
        if (lv.child) html += `<button data-action="new" data-kind="${lv.child}" data-parent="${node.id}" type="button" title="Nova ${LEVELS[lv.child].label}">＋</button>`;
        html += `<button data-action="rename" data-kind="${kind}" data-id="${node.id}" type="button" title="Renomear">✎</button>`;
        html += `<button class="del" data-action="remove" data-id="${node.id}" type="button" title="Excluir">✕</button>`;
        html += '</span>';
      }
      html += '</div>';

      if (kids && isOpen) {
        html += `<div class="children"${kind === 'concurso' ? ` data-list="${node.id}"` : ''}>`;
        html += kids.map((k) => nodeHtml(lv.child, k, level + 1)).join('');
        if (ed && ed.mode === 'new' && ed.parentId === node.id) {
          html += `<div class="node lvl${level + 1}"><span class="toggle"></span>${input('', lv.child)}</div>`;
        } else {
          html += `<button class="add-line" data-action="new" data-kind="${lv.child}" data-parent="${node.id}" type="button">＋ ${kind === 'concurso' ? 'Nova disciplina' : 'Novo assunto'}</button>`;
        }
        html += '</div>';
      }
      // A disciplina é arrastada junto com os seus assuntos
      return kind === 'disciplina' ? `<div class="drag-item" data-id="${node.id}">${html}</div>` : html;
    };

    const creatingConcurso = ed && ed.mode === 'new' && ed.kind === 'concurso';
    sidebar.innerHTML = `
      <div class="tree">
        <div class="side-head">
          <span>Concursos</span>
          <button class="side-new" data-action="new" data-kind="concurso" type="button">＋ Novo concurso</button>
        </div>
        ${db.concursos.map((c) => nodeHtml('concurso', c, 0)).join('')}
        ${creatingConcurso ? `<div class="node lvl0"><span class="toggle"></span>${input('', 'concurso')}</div>` : ''}
        ${!db.concursos.length && !creatingConcurso
          ? '<div class="side-empty">Nenhum concurso ainda. Crie o primeiro para organizar disciplinas e assuntos.</div>' : ''}
      </div>
      <div class="side-foot">
        Backup dos dados (para passar a outro aparelho)
        <div class="row">
          <button class="btn link" data-action="export" type="button">⤓ Exportar</button>
          <button class="btn link" data-action="import" type="button">⤒ Importar</button>
        </div>
      </div>
    `;

    const field = sidebar.querySelector('.tree-input');
    if (field) {
      field.focus();
      field.select();
      let done = false;
      const finish = (save) => {
        if (done) return;
        done = true;
        commitEdit(save ? field.value.trim() : '');
      };
      field.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      });
      field.addEventListener('blur', () => finish(true));
    }
  }

  /* ----- Ordem das disciplinas (arrastar ou teclado) ----- */
  function moveDisciplina(id, newIndex) {
    const loc = locate(id);
    if (!loc || loc.kind !== 'disciplina') return;
    const list = loc.concurso.disciplinas;
    const from = list.indexOf(loc.node);
    const to = Math.max(0, Math.min(list.length - 1, newIndex));
    if (from !== to) {
      list.splice(to, 0, list.splice(from, 1)[0]);
      persist();
    }
    renderSidebar();
    if (ui.view === 'home') renderHome(); // a tela inicial segue a mesma ordem
    const item = sidebar.querySelector(`.drag-item[data-id="${CSS.escape(id)}"]`);
    if (item && from !== to) {
      item.classList.add('just-moved');
      setTimeout(() => item.classList.remove('just-moved'), 1200);
    }
    orderStatus.textContent = `${loc.node.nome}: posição ${to + 1} de ${list.length}.`;
    return item;
  }

  // Aviso para leitores de tela (fica fora do menu, que é redesenhado a cada mudança)
  const orderStatus = Object.assign(document.createElement('div'), { className: 'sr-only', id: 'order-status' });
  orderStatus.setAttribute('aria-live', 'polite');
  document.body.appendChild(orderStatus);

  // Teclado: com a alça selecionada, as setas ↑ ↓ (e Home/End) mudam a posição
  sidebar.addEventListener('keydown', (e) => {
    const handle = e.target.closest('.drag-handle');
    if (!handle) return;
    const loc = locate(handle.dataset.drag);
    const index = loc.concurso.disciplinas.indexOf(loc.node);
    const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: Infinity }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    const item = moveDisciplina(loc.node.id, target);
    const again = item && item.querySelector('.drag-handle');
    if (again) again.focus();
  });

  // Mouse e toque: arrastar pela alça
  sidebar.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.drag-handle');
    if (!handle || ui.editing || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const item = handle.closest('.drag-item');
    const list = item.parentElement;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);

    const startY = e.clientY;
    let lastY = startY;
    let dragging = false;
    let rect, placeholder, scrollTimer;

    const begin = () => {
      dragging = true;
      rect = item.getBoundingClientRect();
      placeholder = document.createElement('div');
      placeholder.className = 'drag-placeholder';
      placeholder.style.height = rect.height + 'px';
      item.before(placeholder);
      Object.assign(item.style, { position: 'fixed', left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px' });
      item.classList.add('dragging');
      document.body.classList.add('is-dragging');
    };

    const place = () => {
      item.style.top = rect.top + (lastY - startY) + 'px';
      // A posição nova é antes da primeira disciplina cujo meio está abaixo do dedo/cursor
      const others = [...list.querySelectorAll(':scope > .drag-item')].filter((x) => x !== item);
      const before = others.find((x) => {
        const r = x.getBoundingClientRect();
        return lastY < r.top + r.height / 2;
      });
      if (before) { if (placeholder.nextElementSibling !== before) before.before(placeholder); }
      else if (others.length) others[others.length - 1].after(placeholder);
    };

    // Rola o menu sozinho quando o item chega perto da borda de cima ou de baixo
    const autoScroll = () => {
      const box = sidebar.getBoundingClientRect();
      const edge = 48;
      let delta = 0;
      if (lastY < box.top + edge) delta = -Math.ceil((box.top + edge - lastY) / 4);
      else if (lastY > box.bottom - edge) delta = Math.ceil((lastY - (box.bottom - edge)) / 4);
      if (delta) { sidebar.scrollTop += delta; place(); }
      scrollTimer = requestAnimationFrame(autoScroll);
    };

    const onMove = (ev) => {
      lastY = ev.clientY;
      if (!dragging) {
        if (Math.abs(lastY - startY) < 5) return;
        begin();
        scrollTimer = requestAnimationFrame(autoScroll);
      }
      place();
    };

    const finish = (ev) => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      cancelAnimationFrame(scrollTimer);
      document.body.classList.remove('is-dragging');
      if (!dragging) return; // foi só um toque na alça
      const cancelled = ev.type === 'pointercancel';
      const newIndex = [...list.querySelectorAll(':scope > .drag-item, :scope > .drag-placeholder')]
        .filter((x) => x !== item)
        .indexOf(placeholder);
      placeholder.remove();
      item.removeAttribute('style');
      item.classList.remove('dragging');
      if (cancelled) renderSidebar();
      else moveDisciplina(item.dataset.id, newIndex);
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  });

  function commitEdit(name) {
    const ed = ui.editing;
    ui.editing = null;
    if (!ed || !name) return render();

    if (ed.mode === 'rename') {
      const loc = locate(ed.id);
      if (loc) loc.node.nome = name;
      persist();
      return render();
    }

    // Criação: concurso → já pede a disciplina; disciplina → já pede o assunto; assunto → abre
    const item = { id: uid(), nome: name };
    if (ed.kind === 'concurso') {
      item.disciplinas = [];
      db.concursos.push(item);
      expanded.add(item.id);
      ui.editing = { mode: 'new', kind: 'disciplina', parentId: item.id };
    } else if (ed.kind === 'disciplina') {
      item.assuntos = [];
      locate(ed.parentId).node.disciplinas.push(item);
      expanded.add(item.id);
      ui.editing = { mode: 'new', kind: 'assunto', parentId: item.id };
    } else {
      item.decks = [];
      locate(ed.parentId).node.assuntos.push(item);
      persist();
      saveExpanded();
      return go('assunto', { assuntoId: item.id, deckId: null });
    }
    persist();
    saveExpanded();
    render();
  }

  function removeNode(id) {
    const loc = locate(id);
    if (!loc) return;
    const decks = decksOfNode(loc.kind, loc.node);
    const extra = decks.length ? ` e ${plural(decks.length, 'PDF importado', 'PDFs importados')} (com o histórico de estudo)` : '';
    const what = { concurso: 'o concurso', disciplina: 'a disciplina', assunto: 'o assunto' }[loc.kind];
    if (!confirm(`Excluir ${what} “${loc.node.nome}”${extra}?`)) return;
    decks.forEach((d) => delete db.decks[d]);
    if (loc.kind === 'concurso') db.concursos.splice(db.concursos.indexOf(loc.node), 1);
    else if (loc.kind === 'disciplina') loc.concurso.disciplinas.splice(loc.concurso.disciplinas.indexOf(loc.node), 1);
    else loc.disciplina.assuntos.splice(loc.disciplina.assuntos.indexOf(loc.node), 1);
    expanded.delete(id);
    persist();
    saveExpanded();
    render();
  }

  function renderCrumbs() {
    const parts = [];
    const loc = ui.assuntoId && locate(ui.assuntoId);
    if (loc) parts.push(loc.concurso.nome, loc.disciplina.nome, loc.assunto.nome);
    const deck = ui.deckId && db.decks[ui.deckId];
    if (deck && ui.view !== 'assunto') parts.push(deck.title);
    crumbs.innerHTML = parts.map((p) => `<span>${esc(p)}</span>`).join('');
  }

  /* =================== Início =================== */
  function renderHome() {
    if (!db.concursos.length) {
      app.innerHTML = `
        <div class="empty-state">
          <h1>Organize seus flashcards por concurso</h1>
          <p>Crie o concurso, as disciplinas e os assuntos no menu lateral.<br>Depois, importe o PDF de flashcards dentro do assunto.</p>
          <div class="steps">
            <div class="step"><b>1. Concurso</b>Ex.: TJ-SP Escrevente</div>
            <div class="step"><b>2. Disciplina</b>Ex.: Língua Portuguesa</div>
            <div class="step"><b>3. Assunto</b>Ex.: Morfologia → importe o PDF</div>
          </div>
          <button class="btn primary" data-action="new" data-kind="concurso" type="button">Criar meu primeiro concurso</button>
        </div>`;
      return;
    }
    app.innerHTML = `
      <div class="overview">
        <h1>Seus estudos</h1>
        ${db.concursos.map((c) => {
          const assuntos = c.disciplinas.flatMap((d) => d.assuntos.map((a) => ({ d, a })));
          return `<section class="ov-conc">
            <h2>${esc(c.nome)}</h2>
            ${assuntos.length ? `<div class="ov-grid">${assuntos.map(({ d, a }) => {
              const n = cardCount(a.decks);
              return `<button class="ov-card" data-action="open-assunto" data-id="${a.id}" type="button">
                <div class="d">${esc(d.nome)}</div>
                <div class="a">${esc(a.nome)}</div>
                <div class="n">${n ? plural(n, 'cartão', 'cartões') : 'Nenhum PDF importado'}</div>
              </button>`;
            }).join('')}</div>`
            : `<p class="note">Sem assuntos ainda. Use o ＋ ao lado de uma disciplina no menu lateral.</p>`}
          </section>`;
        }).join('')}
      </div>`;
  }

  /* =================== Assunto =================== */
  function renderAssunto() {
    const loc = locate(ui.assuntoId);
    const a = loc.assunto;
    const msg = ui.message;
    app.innerHTML = `
      <div class="deck-head">
        <div class="eyebrow">${esc(loc.concurso.nome)} · ${esc(loc.disciplina.nome)}</div>
        <h1>${esc(a.nome)}</h1>
      </div>

      <div class="drop" id="drop">
        <h2>Importar flashcards em PDF</h2>
        <p>${msg && !msg.error ? esc(msg.text) : isTouch()
          ? 'Toque em “Escolher PDF” e selecione o arquivo (no iPhone e iPad, pelo app Arquivos). As tabelas de pergunta e resposta viram cartões deste assunto.'
          : 'Arraste o PDF aqui ou escolha o arquivo. As tabelas de pergunta e resposta viram cartões deste assunto.'}</p>
        ${msg && !msg.error ? '' : '<button class="btn primary" data-action="pick" type="button">Escolher PDF</button>'}
        ${msg && msg.error ? `<div class="error">${esc(msg.text)}</div>` : ''}
      </div>

      <section class="saved">
        <h2>Flashcards deste assunto</h2>
        ${a.decks.length ? a.decks.map((id) => {
          const d = db.decks[id];
          if (!d) return '';
          const n = studySections(d).reduce((t, s) => t + s.cards.length, 0);
          const last = d.studyDays.at(-1);
          return `<div class="saved-item">
            <button class="open" data-action="open-deck" data-id="${esc(id)}" type="button">
              <strong>${esc(d.title)}</strong>
              <div class="meta">${esc(d.fileName)} · ${plural(n, 'cartão', 'cartões')}${last ? ' · último estudo em ' + fmtDate(last) : ''}</div>
            </button>
            <button class="btn link" data-action="delete-deck" data-id="${esc(id)}" type="button">Excluir</button>
          </div>`;
        }).join('') : '<p class="note">Nenhum PDF importado neste assunto ainda.</p>'}
      </section>`;

    const drop = document.getElementById('drop');
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      const f = [...e.dataTransfer.files].find((x) => /\.pdf$/i.test(x.name) || x.type === 'application/pdf');
      if (f) importPdf(f);
      else { ui.message = { text: 'Solte um arquivo PDF.', error: true }; render(); }
    });
  }

  async function importPdf(file) {
    const assuntoId = ui.assuntoId;
    const loc = locate(assuntoId);
    if (!loc) return;
    ui.message = { text: 'Lendo “' + file.name + '”…' };
    render();
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const parsed = await FlashParser.parsePdf(pdfjsLib, data);
      const total = parsed.sections.reduce((n, s) => n + s.cards.length, 0);
      if (!total) {
        ui.message = { text: 'Não encontrei tabelas de flashcards neste PDF. O app espera tabelas de duas colunas (frente e verso), como no modelo.', error: true };
        return render();
      }
      // Reimportar o mesmo arquivo no mesmo assunto atualiza o conteúdo e mantém o histórico e as edições
      const existing = loc.assunto.decks.find((id) =>
        db.decks[id] && db.decks[id].fileName === file.name && db.decks[id].fileSize === file.size);
      const id = existing || uid();
      const old = db.decks[id];
      if (old) carryEdits(old.sections, parsed.sections);
      db.decks[id] = {
        id,
        fileName: file.name,
        fileSize: file.size,
        title: parsed.title || file.name.replace(/\.pdf$/i, ''),
        subtitle: parsed.subtitle,
        sections: parsed.sections,
        importedAt: new Date().toISOString(),
        ratings: old?.ratings || {},
        studyDays: old?.studyDays || [],
        selected: old?.selected || null,
      };
      if (!existing) loc.assunto.decks.push(id);
      persist();
      go('deck', { assuntoId, deckId: id });
    } catch (err) {
      console.error(err);
      ui.message = { text: 'Não foi possível ler o PDF: ' + err.message, error: true };
      render();
    }
  }

  /**
   * Leva as edições do usuário para a nova importação. Só vale quando o texto do PDF
   * daquele cartão não mudou; se o próprio PDF foi corrigido, prevalece o texto novo.
   */
  function carryEdits(oldSections, newSections) {
    const edited = new Map();
    oldSections.forEach((s) => s.cards.forEach((c) => { if (c.orig) edited.set(c.id, c); }));
    newSections.forEach((s) => s.cards.forEach((c) => {
      const o = edited.get(c.id);
      if (o && o.orig.front === c.front && o.orig.back === c.back) {
        c.orig = o.orig;
        c.front = o.front;
        c.back = o.back;
      }
    }));
  }

  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) importPdf(fileInput.files[0]);
    fileInput.value = '';
  });

  function deleteDeck(id) {
    const d = db.decks[id];
    const loc = locateDeck(id);
    if (!d || !confirm(`Excluir os flashcards “${d.title}” e o histórico de estudo?`)) return;
    delete db.decks[id];
    if (loc) loc.assunto.decks = loc.assunto.decks.filter((x) => x !== id);
    persist();
    render();
  }

  /* =================== Baralho (PDF importado) =================== */
  function planSteps(deck) {
    const plan = planSection(deck);
    if (!plan) return null;
    const start = deck.studyDays[0] || today();
    const steps = plan.cards.map((c) => {
      const label = c.front;
      let offset = 0;
      const m = label.match(/(\d+)\s*(hora|dia|semana|m[eê]s)/i);
      if (m) {
        const n = +m[1], unit = m[2].toLowerCase();
        offset = unit.startsWith('hora') ? Math.max(1, Math.round(n / 24))
          : unit.startsWith('semana') ? n * 7
          : unit.startsWith('m') ? n * 30 : n;
      }
      return { label, activity: c.back, date: addDays(start, offset) };
    });
    steps.forEach((s, i) => {
      const next = steps[i + 1]?.date;
      s.done = deck.studyDays.some((d) => d >= s.date && (!next || d < next));
    });
    const due = steps.find((s) => !s.done && s.date <= today());
    if (due) due.due = true;
    return { steps, notes: plan.notes, title: plan.title.replace(/^\d+[.)]\s*/, '') };
  }

  function renderDeck() {
    const deck = db.decks[ui.deckId];
    const sections = studySections(deck);
    const selected = new Set(deck.selected || sections.map((_, i) => i));
    const plan = planSteps(deck);
    const totals = { facil: 0, medio: 0, dificil: 0, novo: 0 };

    const sectionRows = sections.map((s, i) => {
      const st = sectionStats(deck, s);
      Object.keys(st).forEach((k) => { totals[k] += st[k]; });
      const n = s.cards.length;
      return `<label class="section-opt">
        <input type="checkbox" data-sec="${i}" ${selected.has(i) ? 'checked' : ''}>
        <div>
          <div>${esc(s.title)}</div>
          <div class="bar">
            <span class="e" style="width:${(st.facil / n) * 100}%"></span>
            <span class="m" style="width:${(st.medio / n) * 100}%"></span>
            <span class="h" style="width:${(st.dificil / n) * 100}%"></span>
          </div>
        </div>
        <span class="count">${plural(n, 'cartão', 'cartões')}</span>
      </label>`;
    }).join('');

    app.innerHTML = `
      <div class="study-top">
        <button class="btn link" data-action="back-assunto" type="button">← Voltar ao assunto</button>
      </div>
      <div class="deck-head">
        <h1>${esc(deck.title)}</h1>
        ${deck.subtitle ? `<p>${esc(deck.subtitle)}</p>` : ''}
      </div>

      <div class="panel">
        <h3>Seções</h3>
        <div class="row" style="margin-bottom:10px">
          <button class="btn link" data-action="sel-all" type="button">Marcar todas</button>
          <button class="btn link" data-action="sel-none" type="button">Desmarcar todas</button>
        </div>
        <div class="sections">${sectionRows}</div>
        <div class="legend">
          <span><i class="dot" style="background:var(--easy)"></i>Fácil ${totals.facil}</span>
          <span><i class="dot" style="background:var(--medium)"></i>Médio ${totals.medio}</span>
          <span><i class="dot" style="background:var(--hard)"></i>Difícil ${totals.dificil}</span>
          <span><i class="dot" style="background:var(--line)"></i>Não estudado ${totals.novo}</span>
        </div>
        <div class="options">
          <label><input type="checkbox" id="opt-shuffle" checked> Embaralhar</label>
          <label><input type="checkbox" id="opt-weak" ${totals.medio + totals.dificil ? '' : 'disabled'}> Só médios e difíceis</label>
        </div>
        <div class="row">
          <button class="btn primary" data-action="study" type="button">Estudar cartões</button>
          <button class="btn" data-action="table" type="button">Ver e editar cartões</button>
        </div>
      </div>

      ${plan ? `
      <div class="panel">
        <h3>${esc(plan.title)}</h3>
        <table class="plan">
          ${plan.steps.map((s) => `<tr class="${s.done ? 'done' : s.due ? 'due' : ''}">
            <td>${esc(s.label)}</td><td>${esc(s.activity)}</td>
            <td class="date">${fmtDate(s.date)}${s.due ? ' · pendente' : ''}</td>
          </tr>`).join('')}
        </table>
        ${deck.studyDays.length ? '' : '<p class="note">As datas começam a contar na primeira sessão de estudo.</p>'}
        ${plan.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
      </div>` : ''}
    `;

    app.querySelectorAll('[data-sec]').forEach((cb) => cb.addEventListener('change', () => {
      deck.selected = [...app.querySelectorAll('[data-sec]:checked')].map((x) => +x.dataset.sec);
      persist();
    }));
  }

  function setAllSections(on) {
    const deck = db.decks[ui.deckId];
    deck.selected = on ? studySections(deck).map((_, i) => i) : [];
    persist();
    render();
  }

  /* =================== Sessão de estudo =================== */
  function startStudy({ weakOnly, doShuffle, cardIds } = {}) {
    const deck = db.decks[ui.deckId];
    const sections = studySections(deck);
    const sel = new Set(deck.selected || sections.map((_, i) => i));
    let cards = [];
    sections.forEach((s, i) => {
      if (!sel.has(i)) return;
      s.cards.forEach((c) => cards.push({ ...c, section: s }));
    });
    if (cardIds) cards = cards.filter((c) => cardIds.includes(c.id));
    else if (weakOnly) cards = cards.filter((c) => ['medio', 'dificil'].includes(deck.ratings[c.id]?.r));
    if (!cards.length) { alert('Nenhum cartão para estudar com esses filtros.'); return; }
    if (doShuffle) cards = shuffle(cards);
    if (!deck.studyDays.includes(today())) { deck.studyDays.push(today()); persist(); }
    session = { queue: cards, pos: 0, flipped: false, results: {}, requeued: new Set(), total: cards.length };
    go('study');
  }

  function renderCard() {
    if (!session) return go('deck');
    const card = session.queue[session.pos];
    if (!card) return renderSummary();
    const done = Object.keys(session.results).length;
    const [hFront, hBack] = card.section.headers;
    app.innerHTML = `<div class="study">
      <div class="study-top">
        <button class="btn link" data-action="back" type="button">← Voltar</button>
        <span class="row" style="gap:4px">
          <button class="btn link" data-action="edit-current" type="button" title="Editar frente e verso deste cartão numa janela">✎ Editar os dois lados</button>
          <span>${done} de ${session.total}</span>
        </span>
      </div>
      <div class="progress"><span style="width:${(done / session.total) * 100}%"></span></div>
      <div class="scene">
        <div class="flash ${session.flipped ? 'flipped' : ''}" data-action="flip" id="flash">
          <div class="face front">
            <div class="label">${esc(hFront)}</div>
            <div class="section-name">${esc(card.section.title)}</div>
            ${card.num ? `<div class="num">${esc(card.num)}</div>` : ''}
            <div class="content">${esc(card.front)}</div>
            <div class="hint">${isTouch() ? 'Toque no cartão para ver a resposta' : 'Clique ou pressione espaço para ver a resposta'}</div>
            <button class="face-edit" data-action="inline-edit" data-side="front" type="button"
              title="Editar a ${esc(hFront.toLowerCase())} aqui no cartão" aria-label="Editar a frente">✎</button>
          </div>
          <div class="face back">
            <div class="label">${esc(hBack)}</div>
            <div class="section-name">${esc(card.front)}</div>
            <div class="content">${esc(card.back)}</div>
            <div class="hint">Como foi?</div>
            <button class="face-edit" data-action="inline-edit" data-side="back" type="button"
              title="Editar o ${esc(hBack.toLowerCase())} aqui no cartão" aria-label="Editar o verso">✎</button>
          </div>
        </div>
      </div>
      <div class="actions" id="actions"></div>
      <div class="keys"><kbd>Espaço</kbd> virar · <kbd>1</kbd> fácil · <kbd>2</kbd> médio · <kbd>3</kbd> difícil · <kbd>E</kbd> editar · <kbd>Esc</kbd> sair</div>
    </div>`;
    renderActions();
  }

  function renderActions() {
    // Tira o foco dos botões para que Espaço/Enter não acionem um botão e o atalho ao mesmo tempo
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const box = document.getElementById('actions');
    box.innerHTML = session.flipped
      ? Object.entries(RATINGS).map(([k, r]) =>
          `<button class="rate ${r.cls}" data-action="rate" data-r="${k}" type="button">${r.label}<small>${r.hint}</small></button>`).join('')
      : '<button class="btn primary" data-action="flip" type="button">Mostrar resposta</button>';
  }

  function flip() {
    if (session.editing) return; // editando um lado: o cartão não vira
    session.flipped = !session.flipped;
    document.getElementById('flash').classList.toggle('flipped', session.flipped);
    renderActions();
  }

  function rate(r) {
    if (session.editing) return;
    const deck = db.decks[ui.deckId];
    const card = session.queue[session.pos];
    deck.ratings[card.id] = { r, t: Date.now() };
    persist();
    if (!(card.id in session.results)) session.results[card.id] = r;
    // Cartão difícil volta mais adiante na mesma sessão (uma vez)
    if (r === 'dificil' && !session.requeued.has(card.id)) {
      session.requeued.add(card.id);
      session.queue.splice(Math.min(session.pos + 4, session.queue.length), 0, card);
    }
    session.pos++;
    session.flipped = false;
    renderCard();
  }

  function renderSummary() {
    const res = Object.values(session.results);
    const count = (k) => res.filter((x) => x === k).length;
    session.weak = Object.entries(session.results).filter(([, r]) => r !== 'facil').map(([id]) => id);
    session.finished = true;
    app.innerHTML = `
      <div class="summary">
        <h1>Sessão concluída</h1>
        <div class="stats">
          <div class="stat" style="color:var(--easy)"><b>${count('facil')}</b>Fácil</div>
          <div class="stat" style="color:var(--medium)"><b>${count('medio')}</b>Médio</div>
          <div class="stat" style="color:var(--hard)"><b>${count('dificil')}</b>Difícil</div>
        </div>
        <div class="row" style="justify-content:center">
          ${session.weak.length ? `<button class="btn primary" data-action="redo-weak" type="button">Revisar médios e difíceis (${session.weak.length})</button>` : ''}
          <button class="btn" data-action="back" type="button">Voltar aos flashcards</button>
        </div>
      </div>`;
  }

  /* =================== Tabelas no formato do PDF =================== */
  const editedTag = (c) => (c.orig ? ' <span class="tag-edited" title="Texto alterado por você">editado</span>' : '');

  function tableRowHtml(section, c) {
    return `<tr data-card="${esc(c.id)}">
      <td data-label="${esc(section.headers[0])}">${c.num ? esc(c.num) + '. ' : ''}${esc(c.front)}${editedTag(c)}</td>
      <td class="answer" data-label="${esc(section.headers[1])}"><span>${esc(c.back)}</span></td>
      <td class="edit-cell"><button class="icon-btn" data-action="edit-card" data-id="${esc(c.id)}" type="button" title="Editar cartão" aria-label="Editar cartão">✎</button></td>
    </tr>`;
  }

  function renderTable() {
    const deck = db.decks[ui.deckId];
    app.innerHTML = `
      <div class="study-top">
        <button class="btn link" data-action="back" type="button">← Voltar</button>
        <label><input type="checkbox" id="hide-answers" checked> Cobrir respostas (${isTouch() ? 'toque' : 'clique'} para revelar)</label>
      </div>
      <p class="note" style="margin:0 0 20px">Use o ✎ de cada linha para corrigir a frente ou o verso de um cartão.</p>
      <div id="tables" class="hide-answers">
        ${deck.sections.map((s) => `
          <section class="table-section">
            <h2>${esc(s.title)}</h2>
            <table class="cards">
              <thead><tr><th>${esc(s.headers[0])}</th><th>${esc(s.headers[1])}</th><th class="edit-cell"></th></tr></thead>
              <tbody>${s.cards.map((c) => tableRowHtml(s, c)).join('')}</tbody>
            </table>
            ${s.notes.map((n) => `<p class="note">${esc(n)}</p>`).join('')}
          </section>`).join('')}
      </div>`;
    document.getElementById('hide-answers').addEventListener('change', (e) => {
      document.getElementById('tables').classList.toggle('hide-answers', e.target.checked);
    });
  }

  /* =================== Edição de cartões =================== */
  function findCard(deck, cardId) {
    for (const section of deck.sections) {
      const card = section.cards.find((c) => c.id === cardId);
      if (card) return { card, section };
    }
    return null;
  }

  const normalizeText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

  /**
   * Aplica uma edição a um cartão (usada pela janela de edição e pela edição no próprio cartão).
   * changes pode ter só front, só back ou os dois. Devolve uma mensagem de erro ou null se salvou.
   */
  function applyCardEdit(card, changes) {
    const f = normalizeText('front' in changes ? changes.front : card.front);
    const b = normalizeText('back' in changes ? changes.back : card.back);
    if (!f || !b) return 'A frente e o verso não podem ficar vazios.';
    if (f !== card.front || b !== card.back) {
      if (!card.orig) card.orig = { front: card.front, back: card.back };
      card.front = f;
      card.back = b;
      // Voltou a ser igual ao PDF: deixa de contar como editado
      if (card.orig.front === f && card.orig.back === b) delete card.orig;
      persist();
    }
    return null;
  }

  /** Abre a janela de edição da frente e do verso. onSaved(card) é chamado depois de salvar. */
  function openCardEditor(cardId, onSaved) {
    const deck = db.decks[ui.deckId];
    const found = deck && findCard(deck, cardId);
    if (!found) return;
    const { card, section } = found;
    const [hFront, hBack] = section.headers;
    const returnFocus = document.activeElement;

    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="edit-title">
        <h2 id="edit-title">Editar cartão${card.num ? ' ' + esc(card.num) : ''}</h2>
        <div class="modal-sub">${esc(section.title)}</div>
        <form id="edit-form" novalidate>
          <label for="edit-front">${esc(hFront)}</label>
          <textarea id="edit-front" rows="2">${esc(card.front)}</textarea>
          <label for="edit-back">${esc(hBack)}</label>
          <textarea id="edit-back" rows="3">${esc(card.back)}</textarea>
          <div class="modal-error" id="edit-error" role="alert" hidden></div>
          ${card.orig ? `<p class="modal-note">Cartão editado. Original do PDF:<br><b>${esc(card.orig.front)}</b> → ${esc(card.orig.back)}</p>` : ''}
          <div class="modal-actions">
            ${card.orig ? '<button type="button" class="btn link" data-edit="restore">Restaurar original</button>' : ''}
            <span class="spacer"></span>
            <button type="button" class="btn" data-edit="cancel">Cancelar</button>
            <button type="submit" class="btn primary">Salvar</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(wrap);
    document.body.classList.add('modal-open');

    const front = wrap.querySelector('#edit-front');
    const back = wrap.querySelector('#edit-back');
    const error = wrap.querySelector('#edit-error');
    const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, window.innerHeight * 0.35) + 'px'; };
    [front, back].forEach((ta) => { grow(ta); ta.addEventListener('input', () => grow(ta)); });

    const close = () => {
      wrap.remove();
      document.body.classList.remove('modal-open');
      if (returnFocus && returnFocus.focus) returnFocus.focus();
    };

    const save = () => {
      const problem = applyCardEdit(card, { front: front.value, back: back.value });
      if (problem) {
        error.textContent = problem;
        error.hidden = false;
        (normalizeText(front.value) ? back : front).focus();
        return;
      }
      close();
      if (onSaved) onSaved(card);
    };

    wrap.querySelector('#edit-form').addEventListener('submit', (e) => { e.preventDefault(); save(); });
    wrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-edit]');
      if (!btn) return;
      if (btn.dataset.edit === 'cancel') close();
      if (btn.dataset.edit === 'restore') {
        front.value = card.orig.front;
        back.value = card.orig.back;
        [front, back].forEach(grow);
        front.focus();
      }
    });
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
      else if (e.key === 'Tab') {
        // Mantém o foco dentro da janela
        const items = [...wrap.querySelectorAll('textarea, button')];
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });

    // No celular, abrir o teclado logo de cara cobre metade da tela; foca só com teclado físico
    if (!isTouch()) {
      front.focus();
      front.setSelectionRange(front.value.length, front.value.length);
    }
  }

  /** A fila da sessão guarda cópias dos cartões: atualiza todas as cópias deste. */
  function syncSessionCard(card) {
    session.queue.forEach((q) => { if (q.id === card.id) { q.front = card.front; q.back = card.back; } });
  }

  function editCurrentCard() {
    const current = session && session.queue[session.pos];
    if (!current) return;
    session.editing = null;
    openCardEditor(current.id, (card) => {
      syncSessionCard(card);
      renderCard();
    });
  }

  /* ----- Edição no próprio cartão (frente ou verso, no lugar do texto) ----- */
  function startInlineEdit(side) {
    const current = session && session.queue[session.pos];
    const face = app.querySelector(`.face.${side}`);
    if (!current || !face || session.editing) return;
    // Só edita o lado que está à vista
    if ((side === 'back') !== session.flipped) return;

    session.editing = side;
    const [hFront, hBack] = current.section.headers;
    face.classList.add('editing');
    document.getElementById('flash').classList.add('is-editing');
    document.getElementById('actions').classList.add('disabled');

    face.querySelector('.content').innerHTML =
      `<textarea class="inline-edit" rows="2" aria-label="Editar ${esc(side === 'front' ? hFront : hBack)}">${esc(current[side])}</textarea>`;
    const hint = face.querySelector('.hint');
    hint.classList.add('edit-bar');
    hint.innerHTML = `
      <div class="inline-error" role="alert" hidden></div>
      <button class="btn" data-action="inline-cancel" type="button">Cancelar</button>
      <button class="btn primary" data-action="inline-save" type="button">Salvar</button>
      <div class="inline-tip">${isTouch() ? '' : '<kbd>Enter</kbd> salva · <kbd>Esc</kbd> cancela'}</div>`;

    const ta = face.querySelector('.inline-edit');
    const grow = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
    grow();
    ta.addEventListener('input', grow);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveInlineEdit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelInlineEdit(); }
    });
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  function saveInlineEdit() {
    const side = session && session.editing;
    if (!side) return;
    const current = session.queue[session.pos];
    const found = findCard(db.decks[ui.deckId], current.id);
    const ta = app.querySelector('.inline-edit');
    const problem = found && applyCardEdit(found.card, { [side]: ta.value });
    if (problem) {
      const err = app.querySelector('.inline-error');
      err.textContent = problem;
      err.hidden = false;
      ta.focus();
      return;
    }
    if (found) syncSessionCard(found.card);
    session.editing = null;
    renderCard();
    flashSaved(side);
  }

  function cancelInlineEdit() {
    if (!session || !session.editing) return;
    session.editing = null;
    renderCard();
  }

  /** Mostra rapidamente que o lado foi salvo. */
  function flashSaved(side) {
    const face = app.querySelector(`.face.${side}`);
    if (!face) return;
    face.classList.add('saved');
    setTimeout(() => face.classList.remove('saved'), 1400);
  }

  function editCardInTable(cardId) {
    openCardEditor(cardId, (card) => {
      const row = app.querySelector(`tr[data-card="${CSS.escape(card.id)}"]`);
      const { section } = findCard(db.decks[ui.deckId], card.id);
      if (row) {
        row.outerHTML = tableRowHtml(section, card);
        const fresh = app.querySelector(`tr[data-card="${CSS.escape(card.id)}"]`);
        // Depois de editar, a resposta fica à mostra para conferir, e a linha pisca de leve
        fresh.querySelector('td.answer').classList.add('shown');
        fresh.classList.add('just-saved');
        setTimeout(() => fresh.classList.remove('just-saved'), 1600);
      }
    });
  }

  /* =================== Backup (passar dados entre aparelhos) =================== */
  async function exportBackup() {
    const json = JSON.stringify({ app: 'flashcards', version: 1, exportedAt: new Date().toISOString(), data: db });
    const name = `flashcards-backup-${today()}.json`;
    const file = new File([json], name, { type: 'application/json' });
    // No celular, abre a folha de compartilhamento (salvar em Arquivos, Drive, WhatsApp…)
    if (isTouch() && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Backup dos flashcards' }); return; }
      catch (err) { if (err.name === 'AbortError') return; }
    }
    const url = URL.createObjectURL(file);
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  const backupInput = document.getElementById('backup-input');
  backupInput.addEventListener('change', async () => {
    const f = backupInput.files[0];
    backupInput.value = '';
    if (!f) return;
    try {
      const parsed = JSON.parse(await f.text());
      const data = parsed.data || parsed;
      if (!Array.isArray(data.concursos) || typeof data.decks !== 'object') throw new Error('formato inválido');
      if (!confirm('Importar este backup? Os concursos, flashcards e o histórico deste aparelho serão substituídos pelos do arquivo.')) return;
      Object.keys(db).forEach((k) => delete db[k]);
      Object.assign(db, data, { ui: data.ui || { expanded: [] } });
      expanded.clear();
      db.ui.expanded.forEach((id) => expanded.add(id));
      persist();
      go('home', { assuntoId: null, deckId: null });
    } catch (err) {
      alert('Não foi possível importar o backup: ' + err.message);
    }
  });

  /* =================== Sessão do usuário =================== */
  function renderUserBox() {
    const box = document.getElementById('user-box');
    if (!USER) { box.hidden = true; return; }
    box.innerHTML = `<span class="user-name" title="${esc(USER)}">${esc(USER)}</span>
      <button class="logout-btn" data-action="logout" type="button">Sair</button>`;
  }

  async function logout() {
    // Apaga a cópia offline do app, para que ele não abra sem login depois de sair
    try {
      if (window.caches) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
    } catch { /* sem cache: segue */ }
    location.href = '/logout';
  }

  // Se a sessão expirou com o app aberto, volta para o login (sem internet, segue usando offline)
  if (location.protocol.startsWith('http')) {
    fetch('/api/me', { cache: 'no-store' })
      .then((r) => { if (r.status === 401) location.href = '/login'; })
      .catch(() => {});
  }

  /* =================== Eventos =================== */
  document.addEventListener('click', (e) => {
    const cell = e.target.closest('.hide-answers td.answer');
    if (cell) { cell.classList.toggle('shown'); return; }
    // Cliques no campo de edição do cartão não podem virar o cartão
    if (e.target.closest('.face.editing') && !e.target.closest('button')) return;
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const { action: a, id } = el.dataset;

    switch (a) {
      case 'home': go('home', { assuntoId: null, deckId: null }); break;
      case 'toggle-sidebar': document.body.classList.toggle('sidebar-open'); break;
      case 'close-sidebar': document.body.classList.remove('sidebar-open'); break;
      case 'logout': logout(); break;
      case 'export': exportBackup(); break;
      case 'import': backupInput.click(); break;
      case 'toggle':
        expanded.has(id) ? expanded.delete(id) : expanded.add(id);
        saveExpanded();
        renderSidebar();
        break;
      case 'new':
        if (el.dataset.parent) expanded.add(el.dataset.parent);
        ui.editing = { mode: 'new', kind: el.dataset.kind, parentId: el.dataset.parent || null };
        document.body.classList.add('sidebar-open');
        renderSidebar();
        break;
      case 'rename':
        ui.editing = { mode: 'rename', kind: el.dataset.kind, id };
        renderSidebar();
        break;
      case 'remove': removeNode(id); break;
      case 'open-assunto': go('assunto', { assuntoId: id, deckId: null }); break;
      case 'open-deck': go('deck', { deckId: id }); break;
      case 'delete-deck': deleteDeck(id); break;
      case 'back-assunto': go('assunto', { deckId: null }); break;
      case 'pick': fileInput.click(); break;
      case 'sel-all': setAllSections(true); break;
      case 'sel-none': setAllSections(false); break;
      case 'study':
        startStudy({
          doShuffle: document.getElementById('opt-shuffle').checked,
          weakOnly: document.getElementById('opt-weak').checked,
        });
        break;
      case 'table': go('table'); break;
      case 'edit-card': editCardInTable(id); break;
      case 'edit-current': editCurrentCard(); break;
      case 'inline-edit': startInlineEdit(el.dataset.side); break;
      case 'inline-save': saveInlineEdit(); break;
      case 'inline-cancel': cancelInlineEdit(); break;
      case 'flip': flip(); break;
      case 'rate': rate(el.dataset.r); break;
      case 'redo-weak': startStudy({ cardIds: session.weak, doShuffle: true }); break;
      case 'back': go('deck'); break;
    }
  });

  // Ao girar o tablet ou aumentar a janela, a gaveta aberta deixa de fazer sentido
  matchMedia('(min-width: 901px)').addEventListener('change', (e) => {
    if (e.matches) document.body.classList.remove('sidebar-open');
  });

  document.addEventListener('keydown', (e) => {
    if (document.body.classList.contains('modal-open')) return; // a janela de edição trata as próprias teclas
    if (e.key === 'Escape' && document.body.classList.contains('sidebar-open') && !e.target.matches('input')) {
      document.body.classList.remove('sidebar-open');
      return;
    }
    if (!session || session.finished || e.target.matches('input, textarea')) return;
    if (session.editing) {
      if (e.key === 'Escape') cancelInlineEdit();
      return; // durante a edição, atalhos de estudo ficam desligados
    }
    if (e.key === 'e' || e.key === 'E') { e.preventDefault(); startInlineEdit(session.flipped ? 'back' : 'front'); return; }
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flip(); }
    else if (e.key === 'Escape') go('deck');
    else if (session.flipped) {
      const r = Object.entries(RATINGS).find(([, v]) => v.key === e.key);
      if (r) rate(r[0]);
    }
  });

  renderUserBox();
  render();
})();
