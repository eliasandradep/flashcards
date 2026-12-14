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
  // Os quatro botões do Anki, com as mesmas teclas (1 a 4) e as cores do app
  const RATINGS = {
    again: { label: 'De novo', cls: 'again', key: '1', color: '#b83232' },
    hard: { label: 'Difícil', cls: 'hard', key: '2', color: '#d99a22' },
    good: { label: 'Bom', cls: 'good', key: '3', color: '#2a7a52' },
    easy: { label: 'Fácil', cls: 'easy', key: '4', color: '#1b64be' },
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
  db.deleted = db.deleted || {};

  /* ----- Sincronização com a conta (os mesmos dados no computador e no celular) ----- */
  const SYNC_KEY = STORE_KEY + ':sync';
  const CAN_SYNC = !!USER && location.protocol.startsWith('http');
  // rev: versão do servidor que este aparelho já tem; dirty: há mudanças daqui ainda não enviadas
  let syncMeta = null;
  try { syncMeta = JSON.parse(localStorage.getItem(SYNC_KEY)); } catch { syncMeta = null; }
  if (!syncMeta) syncMeta = { rev: 0, dirty: db.concursos.length > 0 || Object.keys(db.decks).length > 0 };
  let syncState = 'idle';   // idle | ok | saving | checking | offline | error | unavailable
  let syncBusy = false;
  let syncTimer = null;
  let changeSeq = 0;

  const saveLocal = () => localStorage.setItem(STORE_KEY, JSON.stringify(db));
  const saveMeta = () => localStorage.setItem(SYNC_KEY, JSON.stringify(syncMeta));
  /** Grava neste aparelho e agenda o envio para a conta. */
  const persist = () => {
    db.savedAt = Date.now();
    saveLocal();
    changeSeq++;
    syncMeta.dirty = true;
    saveMeta();
    scheduleSync(1500);
  };
  // Baralhos de antes do dashboard ganham agenda de revisão a partir da última avaliação de cada cartão
  if (Object.values(db.decks).map((d) => FlashSRS.migrateDeck(d)).includes(true)) persist();
  const expanded = new Set(db.ui.expanded);
  // O que está aberto no menu é de cada aparelho: não precisa ir para a conta
  const saveExpanded = () => { db.ui.expanded = [...expanded]; saveLocal(); };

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
  /** Cartões de estudo de uma disciplina (ou só de um assunto dela), com o baralho de origem. */
  function itemsOf(disc, onlyAssuntoId) {
    const items = [];
    for (const a of disc.assuntos) {
      if (onlyAssuntoId && a.id !== onlyAssuntoId) continue;
      for (const deckId of a.decks) {
        const deck = db.decks[deckId];
        if (!deck) continue;
        for (const section of studySections(deck)) {
          for (const card of section.cards) items.push({ deckId, deck, assuntoId: a.id, assuntoNome: a.nome, section, card });
        }
      }
    }
    return items;
  }
  const isDue = (it, t) => FlashSRS.isDueToday(it.deck.srs && it.deck.srs[it.card.id], t);
  const dueCount = (disc) => { const t = today(); return itemsOf(disc).filter((it) => isDue(it, t)).length; };
  /** Cartões vencidos de um assunto (para o selo no menu). */
  function dueCountAssunto(assunto) {
    const t = today();
    let n = 0;
    for (const id of assunto.decks) {
      const d = db.decks[id];
      if (!d || !d.srs) continue;
      for (const sec of studySections(d)) for (const c of sec.cards) if (FlashSRS.isDueToday(d.srs[c.id], t)) n++;
    }
    return n;
  }

  const cardCount = (deckIds) => deckIds.reduce((n, id) => {
    const d = db.decks[id];
    return n + (d ? studySections(d).reduce((t, s) => t + s.cards.length, 0) : 0);
  }, 0);

  /* =================== Utilidades =================== */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Datas no fuso do aparelho (antes usava UTC e "virava o dia" às 21h no Brasil)
  const today = FlashSRS.today;
  const addDays = FlashSRS.addDays;
  const fmtDate = (iso) => new Date(iso + 'T12:00:00')
    .toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
  const fmtDay = (iso) => { const [, m, d] = iso.split('-'); return `${d}/${m}`; };
  const fmtWeekday = (iso) => new Date(iso + 'T12:00:00')
    .toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: 'short' });
  const fmtNum = (n) => Number(n).toLocaleString('pt-BR');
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
    const st = { again: 0, hard: 0, good: 0, easy: 0, novo: 0 };
    for (const c of section.cards) st[FlashSRS.normRating(deck.ratings[c.id]?.r) || 'novo']++;
    return st;
  }

  /* =================== Estado da interface =================== */
  const ui = {
    view: 'home',        // home | dashboard | assunto | deck | study | table
    discId: null,        // disciplina aberta no dashboard
    dashRange: 30,       // período dos gráficos de evolução (dias)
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
    if (ui.discId && !locate(ui.discId)) Object.assign(ui, { view: ui.view === 'dashboard' ? 'home' : ui.view, discId: null });
    if (ui.view === 'assunto' && ui.assuntoId) {
      const only = decksOf(locate(ui.assuntoId).assunto);
      if (only.length === 1) Object.assign(ui, { view: 'deck', deckId: only[0] });
    }
    FlashCharts.hideTip();
    renderSidebar();
    renderCrumbs();
    if (ui.view === 'dashboard') renderDashboard();
    else if (ui.view === 'assunto') renderAssunto();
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
      const due = kind === 'disciplina' ? dueCount(node) : kind === 'assunto' ? dueCountAssunto(node) : 0;
      const active = (kind === 'assunto' && ui.assuntoId === node.id && ui.view !== 'dashboard') ||
        (kind === 'disciplina' && ui.discId === node.id && ui.view === 'dashboard');

      // Disciplinas (no concurso) e assuntos (na disciplina) podem ser arrastados para mudar a ordem
      const siblings = kind === 'concurso' ? null : siblingsOf(node.id);
      const sortable = siblings && siblings.length > 1 && !renaming;

      let html = `<div class="node lvl${level} ${isOpen ? 'open' : ''} ${active ? 'active' : ''}">`;
      if (sortable) {
        const pos = siblings.indexOf(node) + 1;
        html += `<button class="drag-handle" data-drag="${node.id}" type="button"
          title="Arraste para mudar a ordem (ou use as setas ↑ ↓)"
          aria-label="Mudar a ordem de ${esc(node.nome)}, posição ${pos} de ${siblings.length}. Use as setas para cima e para baixo.">⠿</button>`;
      }
      // O assunto não tem filhos: a alça ocupa o lugar da seta de expandir
      if (kids) html += `<button class="toggle" data-action="toggle" data-id="${node.id}" type="button" aria-label="Expandir">▶</button>`;
      else if (!sortable) html += '<span class="toggle"></span>';
      if (renaming) html += input(node.nome, kind);
      else {
        const action = { assunto: 'open-assunto', disciplina: 'open-disc', concurso: 'toggle' }[kind];
        const tip = kind === 'concurso' ? node.nome : `Abrir o painel de ${node.nome}`;
        html += `<button class="name" data-action="${action}" data-id="${node.id}" type="button" title="${esc(tip)}">${esc(node.nome)}</button>`;
        if (count) html += `<span class="badge">${count}</span>`;
        if (due) html += `<span class="badge due" title="${plural(due, 'cartão para revisar hoje', 'cartões para revisar hoje')}">${fmtNum(due)}</span>`;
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
      return kind === 'concurso' ? html : `<div class="drag-item" data-id="${node.id}">${html}</div>`;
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
        ${syncStatusHtml()}
        Backup dos dados (arquivo)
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

  /* ----- Ordem das disciplinas e dos assuntos (arrastar ou teclado) ----- */
  /** Lista onde o item está: disciplinas do concurso ou assuntos da disciplina. */
  function siblingsOf(id) {
    const loc = locate(id);
    if (!loc) return null;
    if (loc.kind === 'disciplina') return loc.concurso.disciplinas;
    if (loc.kind === 'assunto') return loc.disciplina.assuntos;
    return null;
  }

  function moveNode(id, newIndex) {
    const loc = locate(id);
    const list = siblingsOf(id);
    if (!list) return;
    const from = list.indexOf(loc.node);
    const to = Math.max(0, Math.min(list.length - 1, newIndex));
    if (from !== to) {
      list.splice(to, 0, list.splice(from, 1)[0]);
      persist();
    }
    renderSidebar();
    // As telas que listam esses itens seguem a mesma ordem
    if (from !== to) {
      if (ui.view === 'home') renderHome();
      else if (ui.view === 'dashboard' && loc.kind === 'assunto' && ui.discId === loc.disciplina.id) renderDashboard();
    }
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
    const index = siblingsOf(loc.node.id).indexOf(loc.node);
    const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: Infinity }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    const item = moveNode(loc.node.id, target);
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
      // A posição nova é antes do primeiro item da mesma lista cujo meio está abaixo do dedo/cursor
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
      else moveNode(item.dataset.id, newIndex);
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
    const now = Date.now();
    decks.forEach((d) => { delete db.decks[d]; db.deleted[d] = now; });
    db.deleted[id] = now;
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
    const fromDash = ui.view === 'dashboard' || (ui.view === 'study' && session && session.returnTo === 'dashboard');
    const dloc = fromDash && ui.discId && locate(ui.discId);
    if (dloc) {
      parts.push(dloc.concurso.nome, dloc.disciplina.nome, ui.view === 'study' ? 'Revisão' : 'Painel');
    } else {
      const loc = ui.assuntoId && locate(ui.assuntoId);
      if (loc) parts.push(loc.concurso.nome, loc.disciplina.nome, loc.assunto.nome);
      const deck = ui.deckId && db.decks[ui.deckId];
      // Cartões só criados à mão não têm título próprio (seria o nome do assunto de novo)
      if (deck && ui.view !== 'assunto' && deck.fileName) parts.push(deck.title);
      else if (deck && ui.view !== 'assunto' && !loc) parts.push(deck.title);
    }
    crumbs.innerHTML = parts.map((p) => `<span>${esc(p)}</span>`).join('');
  }

  /* =================== Navegação disciplina → assunto → flashcards =================== */
  /** PDFs que ainda existem num assunto. */
  const decksOf = (assunto) => assunto.decks.filter((id) => db.decks[id]);

  /**
   * Clique na disciplina: mostra os assuntos dela (no menu) e abre o painel.
   * No menu lateral, um segundo clique na disciplina já aberta recolhe os assuntos.
   */
  function openDisciplina(id, fromSidebar) {
    const loc = locate(id);
    if (!loc) return;
    if (fromSidebar && ui.view === 'dashboard' && ui.discId === id && expanded.has(id)) {
      expanded.delete(id);
      saveExpanded();
      renderSidebar();
      return;
    }
    expanded.add(loc.concurso.id);
    expanded.add(id);
    saveExpanded();
    go('dashboard', { discId: id, assuntoId: null, deckId: null });
    // No celular/tablet o menu fica aberto mostrando os assuntos, para tocar num deles em seguida
    if (fromSidebar && loc.disciplina.assuntos.length) document.body.classList.add('sidebar-open');
  }

  /** Clique no assunto: abre os flashcards; sem PDF ainda, abre a importação. */
  function openAssunto(id) {
    const loc = locate(id);
    if (!loc) return;
    expanded.add(loc.concurso.id);
    expanded.add(loc.disciplina.id);
    saveExpanded();
    const decks = decksOf(loc.assunto);
    if (decks.length === 1) go('deck', { assuntoId: id, deckId: decks[0], discId: loc.disciplina.id });
    else go('assunto', { assuntoId: id, deckId: null, discId: loc.disciplina.id });
  }

  /** "Voltar" na tela dos flashcards: vai para a disciplina (ou para a lista, se o assunto tiver vários PDFs antigos). */
  function backFromDeck() {
    const loc = ui.assuntoId && locate(ui.assuntoId);
    if (!loc) return go('home');
    if (decksOf(loc.assunto).length > 1) go('assunto', { deckId: null });
    else go('dashboard', { discId: loc.disciplina.id, assuntoId: null, deckId: null });
  }

  /* =================== Início =================== */
  function renderHome() {
    if (!db.concursos.length) {
      app.innerHTML = `
        <div class="empty-state">
          <h1>Organize seus flashcards por concurso</h1>
          <p>Crie o concurso, as disciplinas e os assuntos no menu lateral.<br>Depois, importe o PDF de flashcards ou crie os cartões dentro do assunto.</p>
          <div class="steps">
            <div class="step"><b>1. Concurso</b>Ex.: TJ-SP Escrevente</div>
            <div class="step"><b>2. Disciplina</b>Ex.: Língua Portuguesa</div>
            <div class="step"><b>3. Assunto</b>Ex.: Morfologia → importe o PDF ou crie os cartões</div>
          </div>
          <button class="btn primary" data-action="new" data-kind="concurso" type="button">Criar meu primeiro concurso</button>
        </div>`;
      return;
    }
    // Situação de cada disciplina (para os cartões e o resumo do dia)
    const t = today();
    const rows = db.concursos.map((c) => ({
      c,
      discs: c.disciplinas.map((d) => {
        const items = itemsOf(d);
        const counts = { dominado: 0, aprendendo: 0, revisar: 0, novo: 0 };
        for (const it of items) counts[FlashSRS.cardStatus(it.deck.srs && it.deck.srs[it.card.id], t)]++;
        return { d, total: items.length, counts };
      }),
    }));
    const allDue = rows.flatMap((r) => r.discs).reduce((n, x) => n + x.counts.revisar, 0);
    const dueDiscs = rows.flatMap((r) => r.discs.filter((x) => x.counts.revisar).map((x) => ({ ...x, c: r.c })));

    app.innerHTML = `
      <div class="overview">
        <h1>Seus estudos</h1>
        <div class="today-banner ${allDue ? 'is-due' : ''}">
          <span class="status-icon" aria-hidden="true">${allDue ? '⏰' : '✓'}</span>
          <div>
            <strong>${allDue ? `${plural(allDue, 'cartão para revisar hoje', 'cartões para revisar hoje')}` : 'Nenhuma revisão pendente hoje'}</strong>
            <div class="muted">${allDue
              ? dueDiscs.map((x) => `${esc(x.d.nome)} (${fmtNum(x.counts.revisar)})`).join(' · ')
              : 'Abra uma disciplina para ver a evolução e estudar cartões novos.'}</div>
          </div>
        </div>
        <div class="legend status-legend" id="ov-legend"></div>
        ${rows.map(({ c, discs }) => `
          <section class="ov-conc">
            <h2>${esc(c.nome)}</h2>
            ${discs.length ? `<div class="ov-grid">${discs.map(({ d, total, counts }) => `
              <button class="ov-card" data-action="open-disc" data-id="${d.id}" type="button">
                <div class="a">${esc(d.nome)}</div>
                <div class="n">${total ? plural(total, 'cartão', 'cartões') + ` · ${Math.round((counts.dominado / total) * 100)}% dominados` : 'Nenhum cartão ainda'}</div>
                ${total ? `<div class="ov-bar" data-disc="${d.id}"></div>` : ''}
                ${counts.revisar ? `<div class="due-chip"><span aria-hidden="true">⏰</span> ${plural(counts.revisar, 'para revisar', 'para revisar')}</div>` : ''}
              </button>`).join('')}</div>`
            : '<p class="note">Sem disciplinas ainda. Use o ＋ ao lado do concurso no menu lateral.</p>'}
          </section>`).join('')}
      </div>`;

    // Barras finas de situação + uma legenda só para todas
    for (const { discs } of rows) {
      for (const { d, total, counts } of discs) {
        const box = total && app.querySelector(`.ov-bar[data-disc="${CSS.escape(d.id)}"]`);
        if (box) FlashCharts.segmented(box, statusParts(counts), { ariaLabel: `Situação dos cartões de ${d.nome}` });
      }
    }
    if (app.querySelector('.ov-bar')) FlashCharts.legend(document.getElementById('ov-legend'), statusParts({}));
  }

  /* =================== Dashboard da disciplina =================== */
  // Cores validadas para daltonismo (ver charts.js); os números ficam sempre na cor do texto
  const STATUS = [
    { key: 'dominado', name: 'Dominados', color: '#1b64be', ink: '#fff' },
    { key: 'aprendendo', name: 'Aprendendo', color: '#6aabf1', ink: '#0b0b0b' },
    { key: 'revisar', name: 'Para revisar', color: '#f47230', ink: '#fff' },
    { key: 'novo', name: 'Não estudados', color: '#c9d3de', ink: '#0b0b0b' },
  ];
  const RATING_SERIES = Object.entries(RATINGS).map(([key, r]) => ({ key, name: r.label, color: r.color }));
  const dayTotal = (d) => d.again + d.hard + d.good + d.easy;

  /** Cartões novos que ainda cabem no limite de hoje (20 por assunto, como no Anki). */
  function newAvailable(items) {
    const byDeck = new Map();
    for (const it of items) {
      if (it.deck.srs && it.deck.srs[it.card.id]) continue;
      byDeck.set(it.deckId, (byDeck.get(it.deckId) || 0) + 1);
    }
    let n = 0;
    for (const [deckId, count] of byDeck) n += Math.min(count, FlashSRS.newLeftToday(db.decks[deckId]));
    return n;
  }
  const statusParts = (counts) => STATUS.map((s) => ({ ...s, value: counts[s.key] || 0 }));

  /**
   * Cartões do painel aberto: a disciplina inteira (tela do painel) ou só o assunto/PDF
   * (tela dos flashcards do assunto).
   */
  function dashScope() {
    if (ui.view === 'deck' || (ui.view === 'study' && session && session.returnTo === 'deck')) {
      const loc = locateDeck(ui.deckId);
      return {
        kind: 'assunto', loc,
        items: itemsOf(loc.disciplina, loc.assunto.id).filter((it) => it.deckId === ui.deckId),
      };
    }
    const loc = locate(ui.discId);
    return { kind: 'disciplina', loc, items: itemsOf(loc.disciplina) };
  }

  /**
   * Painel de informações. Sem argumentos: painel da disciplina.
   * Com { middle, foot, after }: painel do assunto, com os controles de estudo do PDF no meio.
   */
  function renderDashboard(extra) {
    const scope = dashScope();
    const { loc, items } = scope;
    const disc = loc.disciplina;
    const isAssunto = scope.kind === 'assunto';
    const where = isAssunto ? 'este assunto' : 'esta disciplina';

    const head = isAssunto ? `
      <div class="study-top">
        <button class="btn link" data-action="back-assunto" type="button">← Voltar à disciplina</button>
      </div>
      <div class="deck-head dash-head">
        <div class="eyebrow">${esc(loc.concurso.nome)} · ${esc(disc.nome)}</div>
        <h1>${esc(loc.assunto.nome)}</h1>
        ${extra.subtitle ? `<p class="muted">${esc(extra.subtitle)}</p>` : ''}
      </div>` : `
      <div class="deck-head dash-head">
        <div class="eyebrow">${esc(loc.concurso.nome)}</div>
        <h1>${esc(disc.nome)}</h1>
      </div>`;

    if (isAssunto && !items.length) {
      app.innerHTML = head + extra.middle + extra.foot;
      if (extra.after) extra.after();
      return;
    }
    if (!items.length) {
      app.innerHTML = `${head}
        <div class="empty-state">
          <h2>Ainda não há cartões nesta disciplina</h2>
          <p>Importe um PDF de flashcards ou crie cartões em um dos assuntos para acompanhar aqui a evolução e as revisões.</p>
          <div class="row" style="justify-content:center">
            ${disc.assuntos.map((a) => `<button class="btn" data-action="open-assunto" data-id="${a.id}" type="button">${esc(a.nome)}</button>`).join('')}
            <button class="btn primary" data-action="new" data-kind="assunto" data-parent="${disc.id}" type="button">＋ Novo assunto</button>
          </div>
        </div>`;
      return;
    }

    const st = FlashSRS.computeStats(items, { rangeDays: ui.dashRange });
    const due = st.counts.revisar;
    const novos = st.counts.novo;
    const novosHoje = newAvailable(items);
    const pctMastered = Math.round((st.counts.dominado / st.total) * 100);

    // Situação do dia: está na hora de revisar?
    let status;
    if (due) {
      status = {
        cls: 'is-due', icon: '⏰', title: 'Hora de revisar',
        text: st.overdue ? `${plural(st.overdue, 'cartão está atrasado', 'cartões estão atrasados')} desde dias anteriores.` : 'Revise hoje para manter a memória em dia.',
      };
    } else if (!st.studiedEver) {
      status = { cls: 'is-new', icon: '●', title: 'Comece a estudar', text: `${plural(novos, 'cartão novo espera', 'cartões novos esperam')} por você.` };
    } else {
      status = {
        cls: 'is-ok', icon: '✓', title: 'Revisões em dia',
        text: st.nextDue
          ? `Próxima revisão: ${fmtWeekday(st.nextDue)} (${plural(st.nextDueCount, 'cartão', 'cartões')}).`
          : 'Nenhuma revisão agendada.',
      };
    }

    const acc = st.accuracy7;
    const accDelta = acc != null && st.accuracyPrev7 != null ? acc - st.accuracyPrev7 : null;
    const deltaHtml = accDelta == null ? '<span class="muted">sem semana anterior para comparar</span>'
      : accDelta === 0 ? '<span class="muted">igual à semana anterior</span>'
      : `<span class="delta ${accDelta > 0 ? 'up' : 'down'}"><span aria-hidden="true">${accDelta > 0 ? '▲' : '▼'}</span> ${Math.abs(accDelta)} p.p. vs. 7 dias anteriores</span>`;

    const rangeLabel = `${ui.dashRange} dias`;
    const dailyData = st.daily.map((d) => ({
      label: d.day === st.today ? 'hoje' : fmtDay(d.day),
      title: d.day === st.today ? `Hoje, ${fmtDay(d.day)}` : fmtWeekday(d.day),
      values: d,
    }));
    const evoData = st.evolution.map((d) => ({
      label: d.day === st.today ? 'hoje' : fmtDay(d.day),
      title: d.day === st.today ? `Hoje, ${fmtDay(d.day)}` : fmtWeekday(d.day),
      values: d,
    }));
    const fcData = st.forecast.map((d, i) => ({
      label: i === 0 ? 'hoje' : i === 1 ? 'amanhã' : fmtDay(d.day),
      title: i === 0 ? 'Hoje (inclui atrasados)' : i === 1 ? `Amanhã, ${fmtDay(d.day)}` : fmtWeekday(d.day),
      values: { value: d.value },
    }));
    const fcMax = st.forecast.reduce((b, d, i) => (d.value > st.forecast[b].value ? i : b), 0);
    const EVO_SERIES = [
      { key: 'estudados', name: 'Estudados', color: '#6aabf1' },
      { key: 'dominados', name: 'Dominados', color: '#1b64be' },
    ];

    const tableView = (caption, headers, rowsHtml) => `
      <details class="table-view">
        <summary>Ver dados em tabela</summary>
        <div class="table-scroll"><table class="data-table">
          <caption class="sr-only">${esc(caption)}</caption>
          <thead><tr>${headers.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table></div>
      </details>`;

    app.innerHTML = `${head}
      <section class="dash-hero ${status.cls}">
        <div class="hero-main">
          <div class="hero-label">Para revisar hoje</div>
          <div class="hero-figure">${fmtNum(due)}</div>
          <div class="hero-status"><span class="status-icon" aria-hidden="true">${status.icon}</span>
            <div><strong>${esc(status.title)}</strong><div class="muted">${esc(status.text)}</div></div>
          </div>
        </div>
        <div class="hero-actions">
          ${due ? `<button class="btn primary big" data-action="dash-review" type="button">Revisar agora (${fmtNum(due)})</button>` : ''}
          ${novosHoje ? `<button class="btn ${due ? '' : 'primary'} big" data-action="dash-new" type="button">Estudar novos (${fmtNum(novosHoje)})</button>` : ''}
          ${novos && !novosHoje ? `<button class="btn big" data-action="dash-new-extra" type="button" title="O limite de cartões novos de hoje já foi atingido">Estudar mais novos (${fmtNum(novos)})</button>` : ''}
          ${!due && !novos ? `<button class="btn big" data-action="dash-all" type="button">Revisar tudo (${fmtNum(st.total)})</button>` : ''}
          ${novos > novosHoje ? `<div class="muted small hero-note">${novosHoje ? `Hoje: até ${FlashSRS.CONF.newPerDay} cartões novos por assunto, como no Anki.` : `Limite de ${FlashSRS.CONF.newPerDay} cartões novos por assunto atingido hoje.`}</div>` : ''}
        </div>
      </section>

      ${isAssunto ? extra.middle : `<section class="panel">
        <h3>Assuntos</h3>
        <p class="chart-sub">Clique no assunto para abrir os flashcards e estudar</p>
        <div class="legend" id="leg-assuntos"></div>
        <div class="table-scroll">
          <table class="data-table assunto-table">
            <thead><tr><th scope="col">Assunto</th><th scope="col">Situação</th><th scope="col" class="num">Para revisar</th><th scope="col" class="num col-wide">Dominados</th><th scope="col" class="col-wide">Último estudo</th><th scope="col"><span class="sr-only">Ações</span></th></tr></thead>
            <tbody>${disc.assuntos.map((as) => {
              const a = st.assuntos.find((x) => x.id === as.id);
              if (!a) return `
              <tr>
                <td><button class="link-btn" data-action="open-assunto" data-id="${as.id}" type="button">${esc(as.nome)}</button>
                  <div class="muted small">sem flashcards</div></td>
                <td colspan="2" class="muted small">Importe o PDF de flashcards ou crie os cartões.</td><td class="col-wide"></td><td class="col-wide"></td>
                <td class="num"><button class="btn small" data-action="open-assunto" data-id="${as.id}" type="button">Adicionar cartões</button></td>
              </tr>`;
              return `
              <tr>
                <td><button class="link-btn" data-action="open-assunto" data-id="${a.id}" type="button">${esc(a.nome)}</button>
                  <div class="muted small">${plural(a.total, 'cartão', 'cartões')}</div></td>
                <td class="bar-cell"><div class="row-bar" data-assunto="${a.id}"></div></td>
                <td class="num tnum">${a.counts.revisar ? `<strong>${fmtNum(a.counts.revisar)}</strong>` : '<span class="muted">0</span>'}</td>
                <td class="num tnum col-wide">${Math.round((a.counts.dominado / a.total) * 100)}%</td>
                <td class="col-wide">${a.last ? fmtDate(FlashSRS.dateOf(a.last)) : '<span class="muted">nunca</span>'}</td>
                <td class="num actions-cell">${a.counts.revisar
                  ? `<button class="btn small" data-action="dash-review-assunto" data-id="${a.id}" type="button">Revisar</button>` : ''}
                  <button class="btn small primary" data-action="open-assunto" data-id="${a.id}" type="button">Estudar</button></td>
              </tr>`;
            }).join('')}</tbody>
          </table>
        </div>
      </section>`}

      <section class="kpis" aria-label="Indicadores">
        <div class="kpi">
          <div class="kpi-label">Revisados hoje</div>
          <div class="kpi-value">${fmtNum(st.reviewedToday)}</div>
          <div class="kpi-sub muted">${st.reviewsToday ? plural(st.reviewsToday, 'resposta', 'respostas') + ' no total' : 'nenhuma revisão ainda hoje'}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Acerto em 7 dias</div>
          <div class="kpi-value">${acc == null ? '–' : acc + '%'}</div>
          <div class="kpi-sub">${acc == null ? '<span class="muted">sem revisões na semana</span>' : deltaHtml}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Dominados</div>
          <div class="kpi-value">${pctMastered}%</div>
          <div class="kpi-sub muted">${fmtNum(st.counts.dominado)} de ${plural(st.total, 'cartão', 'cartões')}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Sequência de estudo</div>
          <div class="kpi-value">${plural(st.streak, 'dia', 'dias')}</div>
          <div class="kpi-sub muted">${st.streak ? 'seguidos estudando ' + where : 'estude hoje para começar'}</div>
        </div>
      </section>

      <section class="panel">
        <h3>Situação dos cartões</h3>
        <div id="dash-status"></div>
        <div class="legend" id="dash-status-legend"></div>
        <p class="note">Dominado: cartão “maduro” do Anki, com intervalo de 21 dias ou mais. Aprendendo: em aprendizado ou com intervalo menor.</p>
        ${tableView('Situação dos cartões', ['Situação', 'Cartões', '%'],
          STATUS.map((s) => `<tr><td>${s.name}</td><td class="tnum">${fmtNum(st.counts[s.key])}</td><td class="tnum">${Math.round((st.counts[s.key] / st.total) * 100)}%</td></tr>`).join(''))}
      </section>

      <div class="dash-filter" role="group" aria-label="Período dos gráficos de evolução">
        <span class="muted">Evolução:</span>
        ${[30, 90].map((n) => `<button class="seg-btn ${ui.dashRange === n ? 'on' : ''}" data-action="dash-range" data-range="${n}" type="button" aria-pressed="${ui.dashRange === n}">Últimos ${n} dias</button>`).join('')}
      </div>

      <div class="dash-grid">
        <section class="panel">
          <h3>Revisões por dia</h3>
          <p class="chart-sub">Respostas em cada dia, por botão · ${rangeLabel}</p>
          <div class="legend" id="leg-daily"></div>
          <div class="chart" id="chart-daily"></div>
          ${tableView('Revisões por dia', ['Dia', ...RATING_SERIES.map((r) => r.name), 'Total'],
            st.daily.filter(dayTotal).reverse().map((d) =>
              `<tr><td>${fmtWeekday(d.day)}</td>${RATING_SERIES.map((r) => `<td class="tnum">${d[r.key]}</td>`).join('')}<td class="tnum">${dayTotal(d)}</td></tr>`).join('') ||
              '<tr><td colspan="6">Nenhuma revisão no período.</td></tr>')}
        </section>

        <section class="panel">
          <h3>Cartões estudados e dominados</h3>
          <p class="chart-sub">Total acumulado ao fim de cada dia · ${rangeLabel}</p>
          <div class="legend" id="leg-evo"></div>
          <div class="chart" id="chart-evo"></div>
          ${tableView('Cartões estudados e dominados', ['Dia', 'Estudados', 'Dominados'],
            st.evolution.slice().reverse().map((d) => `<tr><td>${fmtWeekday(d.day)}</td><td class="tnum">${d.estudados}</td><td class="tnum">${d.dominados}</td></tr>`).join(''))}
        </section>
      </div>

      <section class="panel">
        <h3>Próximas revisões</h3>
        <p class="chart-sub">Cartões que vencem em cada um dos próximos 14 dias (hoje inclui os atrasados)</p>
        <div class="chart" id="chart-forecast"></div>
        ${tableView('Próximas revisões', ['Dia', 'Cartões'],
          fcData.map((d) => `<tr><td>${esc(d.title)}</td><td class="tnum">${d.values.value}</td></tr>`).join(''))}
      </section>

      <section class="panel">
        <h3>Pontos de atenção</h3>
        ${st.attention.length ? `
          <p class="chart-sub">Os cartões em que você mais errou (“De novo” num cartão já em revisão)</p>
          <ol class="attention">${st.attention.map((it) => `
            <li>
              <div class="att-q">${esc(it.card.front)}</div>
              <div class="muted small">${esc(isAssunto ? it.section.title : it.assuntoNome)} · ${plural(it.state.e, 'erro', 'erros')} em ${plural(it.state.n, 'resposta', 'respostas')} · última: ${esc(RATINGS[FlashSRS.normRating(it.state.r)] ? RATINGS[FlashSRS.normRating(it.state.r)].label : '–')}${FlashSRS.isLeech(it.state) ? ' · <span class="tag-edited tag-leech" title="No Anki, cartão com 8 erros ou mais é marcado como sanguessuga">sanguessuga</span>' : ''}</div>
            </li>`).join('')}</ol>
          <button class="btn" data-action="dash-attention" type="button">Revisar estes ${plural(st.attention.length, 'cartão', 'cartões')}</button>`
        : '<p class="note" style="margin-top:0">Nenhum erro em cartões já em revisão até agora.</p>'}
      </section>

      <details class="panel how">
        <summary>Como funciona a revisão</summary>
        <p>As revisões seguem as mesmas regras do Anki (algoritmo SM-2, com as opções padrão). Cada botão mostra quando o cartão volta.</p>
        <ul>
          <li><b>Cartão novo</b>: passa por duas etapas de aprendizado na mesma sessão (1 min e 10 min). <b>Bom</b> avança uma etapa; depois da última, o cartão volta em 1 dia. <b>Fácil</b> pula o aprendizado e volta em 4 dias. <b>De novo</b> recomeça as etapas.</li>
          <li><b>Cartão em revisão</b>: <b>Bom</b> multiplica o intervalo pela facilidade do cartão (começa em 250%); <b>Difícil</b> aumenta só 20% e reduz a facilidade; <b>Fácil</b> dá um bônus de 30% e aumenta a facilidade.</li>
          <li><b>De novo</b> num cartão em revisão conta como erro: a facilidade cai 20% e o cartão volta em 10 min; depois recomeça com 1 dia.</li>
        </ul>
        <p>Até ${FlashSRS.CONF.newPerDay} cartões novos por dia em cada assunto. O cartão conta como <b>dominado</b> (“maduro”, no Anki) quando o intervalo chega a 21 dias. Com 8 erros, vira <b>sanguessuga</b> e aparece nos pontos de atenção.</p>
      </details>
      ${isAssunto ? extra.foot : ''}`;
    if (isAssunto && extra.after) extra.after();

    // Gráficos
    FlashCharts.segmented(document.getElementById('dash-status'), statusParts(st.counts),
      { tall: true, legend: document.getElementById('dash-status-legend'), ariaLabel: 'Situação dos cartões' });
    FlashCharts.legend(document.getElementById('leg-daily'), RATING_SERIES, 'rect');
    FlashCharts.columns(document.getElementById('chart-daily'), dailyData, RATING_SERIES, {
      ariaLabel: `Revisões por dia nos últimos ${ui.dashRange} dias`,
      emptyText: 'Nenhuma revisão neste período',
      labelIndexes: [dailyData.reduce((b, d, i, arr) => (dayTotal(d.values) > dayTotal(arr[b].values) ? i : b), 0)],
    });
    FlashCharts.legend(document.getElementById('leg-evo'), EVO_SERIES, 'line');
    FlashCharts.lines(document.getElementById('chart-evo'), evoData, EVO_SERIES, {
      ariaLabel: `Cartões estudados e dominados nos últimos ${ui.dashRange} dias`,
    });
    FlashCharts.columns(document.getElementById('chart-forecast'), fcData,
      [{ key: 'value', name: 'cartões para revisar', color: '#f47230' }], {
        height: 180,
        ariaLabel: 'Próximas revisões nos próximos 14 dias',
        emptyText: 'Nada agendado para os próximos 14 dias',
        labelIndexes: [...new Set([0, fcMax])],
        xLabelEvery: window.innerWidth < 640 ? 3 : 1,
        xLabelFrom: 'start',
      });
    for (const a of st.assuntos) {
      const box = app.querySelector(`.row-bar[data-assunto="${CSS.escape(a.id)}"]`);
      if (box) FlashCharts.segmented(box, statusParts(a.counts), { ariaLabel: `Situação de ${a.nome}` });
    }
    const legA = document.getElementById('leg-assuntos');
    if (legA) FlashCharts.legend(legA, STATUS, 'rect');
  }

  /** Inicia uma sessão de estudo a partir do dashboard. */
  function startDashSession(filter, { order = 'due', newLimit = false } = {}) {
    const scope = dashScope();
    const t = today();
    let items = scope.items.filter((it) => filter(it, t));
    if (newLimit) {
      // Limite diário de cartões novos de cada assunto (como no Anki)
      const left = new Map();
      items = items.filter((it) => {
        if (!left.has(it.deckId)) left.set(it.deckId, FlashSRS.newLeftToday(it.deck));
        const n = left.get(it.deckId);
        if (n <= 0) return false;
        left.set(it.deckId, n - 1);
        return true;
      });
    }
    if (!items.length) { alert('Nenhum cartão para estudar agora.'); return; }
    if (order === 'due') {
      // Os mais atrasados primeiro; entre os do mesmo dia, ordem aleatória
      items = shuffle(items).sort((a, b) => a.deck.srs[a.card.id].d.localeCompare(b.deck.srs[b.card.id].d));
    } else if (order === 'shuffle') items = shuffle(items);
    startSession(items.map((it) => ({ ...it.card, section: it.section, deckId: it.deckId })),
      scope.kind === 'assunto' ? 'deck' : 'dashboard');
  }

  /* =================== Assunto =================== */
  function renderAssunto() {
    const loc = locate(ui.assuntoId);
    const a = loc.assunto;
    const msg = ui.message;
    const decks = decksOf(a);
    const head = `
      <div class="study-top">
        <button class="btn link" data-action="open-disc" data-id="${loc.disciplina.id}" type="button">← Voltar à disciplina</button>
      </div>
      <div class="deck-head">
        <div class="eyebrow">${esc(loc.concurso.nome)} · ${esc(loc.disciplina.nome)}</div>
        <h1>${esc(a.nome)}</h1>
      </div>`;

    // Dados antigos: assunto com mais de um PDF. Mostra a lista, sem permitir importar outro.
    if (decks.length > 1) {
      app.innerHTML = `${head}
      <section class="saved">
        <h2>Flashcards deste assunto</h2>
        ${decks.map((id) => {
          const d = db.decks[id];
          const n = studySections(d).reduce((t, s) => t + s.cards.length, 0);
          const last = d.studyDays.at(-1);
          return `<div class="saved-item">
            <button class="open" data-action="open-deck" data-id="${esc(id)}" type="button">
              <strong>${esc(d.title)}</strong>
              <div class="meta">${esc(d.fileName)} · ${plural(n, 'cartão', 'cartões')}${last ? ' · último estudo em ' + fmtDate(last) : ''}</div>
            </button>
            <button class="btn link" data-action="delete-deck" data-id="${esc(id)}" type="button">Excluir</button>
          </div>`;
        }).join('')}
      </section>`;
      return;
    }

    app.innerHTML = `${head}
      <div class="start-choices">
      <div class="drop" id="drop">
        <h2>Importar flashcards em PDF</h2>
        <p>${msg && !msg.error ? esc(msg.text) : isTouch()
          ? 'Toque em “Escolher PDF” e selecione o arquivo (no iPhone e iPad, pelo app Arquivos). As tabelas de pergunta e resposta viram cartões deste assunto.'
          : 'Arraste o PDF aqui ou escolha o arquivo. As tabelas de pergunta e resposta viram cartões deste assunto.'}</p>
        ${msg && !msg.error ? '' : '<button class="btn primary" data-action="pick" type="button">Escolher PDF</button>'}
        ${msg && msg.error ? `<div class="error">${esc(msg.text)}</div>` : ''}
        <p class="note drop-note">Cada assunto recebe um arquivo de flashcards. Depois de importado, é só clicar no assunto para estudar.</p>
      </div>
      <div class="manual-box">
        <h2>Criar cartões manualmente</h2>
        <p>Escreva a pergunta (frente) e a resposta (verso) de cada cartão. Se quiser, importe o PDF deste assunto depois: os seus cartões continuam lá.</p>
        <button class="btn primary" data-action="add-card" type="button">＋ Adicionar cartão</button>
      </div>
      </div>`;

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
    const current = decksOf(loc.assunto).map((id) => db.decks[id]);
    // Só cartões criados à mão: o PDF entra no mesmo baralho, junto com eles
    const manualDeck = current.length === 1 && !current[0].fileName ? current[0] : null;
    if (current.length && !manualDeck) {
      // O assunto já tem um PDF: não aceita outro (para trocar, exclua os atuais antes)
      alert('Este assunto já tem flashcards importados de um PDF. Para usar outro PDF, clique em “Excluir estes flashcards” no fim da tela dos flashcards.');
      return;
    }
    if (!manualDeck) {
      ui.message = { text: 'Lendo “' + file.name + '”…' };
      render();
    }
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const parsed = await FlashParser.parsePdf(pdfjsLib, data);
      const total = parsed.sections.reduce((n, s) => n + s.cards.length, 0);
      if (!total && manualDeck) {
        alert('Não encontrei tabelas de flashcards neste PDF. O app espera tabelas de duas colunas (frente e verso), como no modelo.');
        return;
      }
      if (!total) {
        ui.message = { text: 'Não encontrei tabelas de flashcards neste PDF. O app espera tabelas de duas colunas (frente e verso), como no modelo.', error: true };
        return render();
      }
      if (manualDeck) {
        const base = manualDeck.sections.length;
        Object.assign(manualDeck, {
          fileName: file.name,
          fileSize: file.size,
          title: parsed.title || file.name.replace(/\.pdf$/i, ''),
          subtitle: parsed.subtitle,
          pdfAt: new Date().toISOString(),
        });
        // Ids dos cartões do PDF ganham o prefixo "p" para não coincidir com os já existentes
        for (const sec of parsed.sections) {
          for (const c of sec.cards) c.id = 'p' + c.id;
          manualDeck.sections.push(sec);
        }
        selectNewSections(manualDeck, base);
        persist();
        ui.message = null;
        return go('deck', { assuntoId, deckId: manualDeck.id, discId: loc.disciplina.id });
      }
      const id = uid();
      loc.assunto.decks = []; // remove referências a PDFs que já não existem
      db.decks[id] = {
        id,
        fileName: file.name,
        fileSize: file.size,
        title: parsed.title || file.name.replace(/\.pdf$/i, ''),
        subtitle: parsed.subtitle,
        sections: parsed.sections,
        importedAt: new Date().toISOString(),
        ratings: {},
        srs: {},
        log: [],
        studyDays: [],
        selected: null,
      };
      loc.assunto.decks.push(id);
      persist();
      go('deck', { assuntoId, deckId: id, discId: loc.disciplina.id });
    } catch (err) {
      console.error(err);
      if (manualDeck) { alert('Não foi possível ler o PDF: ' + err.message); return; }
      ui.message = { text: 'Não foi possível ler o PDF: ' + err.message, error: true };
      render();
    }
  }

  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) importPdf(fileInput.files[0]);
    fileInput.value = '';
  });

  function deleteDeck(id) {
    const d = db.decks[id];
    const loc = locateDeck(id);
    if (!d || !confirm(`Excluir os flashcards “${d.title}” e o histórico de estudo?\n\nDepois disso o assunto fica vazio e você pode importar outro PDF ou criar cartões.`)) return;
    delete db.decks[id];
    db.deleted[id] = Date.now();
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
    const totals = { again: 0, hard: 0, good: 0, easy: 0, novo: 0 };
    const manualCount = sections.reduce((n, s) => n + s.cards.filter((c) => c.manual).length, 0);

    const sectionRows = sections.map((s, i) => {
      const st = sectionStats(deck, s);
      Object.keys(st).forEach((k) => { totals[k] += st[k]; });
      const n = s.cards.length;
      return `<label class="section-opt">
        <input type="checkbox" data-sec="${i}" ${selected.has(i) ? 'checked' : ''}>
        <div>
          <div>${esc(s.title)}</div>
          <div class="bar">${Object.keys(RATINGS).map((k) =>
            `<span style="width:${(st[k] / n) * 100}%;background:${RATINGS[k].color}"></span>`).join('')}</div>
        </div>
        <span class="count">${plural(n, 'cartão', 'cartões')}</span>
      </label>`;
    }).join('');

    const middle = `
      <div class="panel">
        <h3>Estudar por seção</h3>
        <p class="chart-sub">Escolha as seções${deck.fileName ? ' do PDF' : ''} e estude na ordem que preferir</p>
        <div class="row" style="margin-bottom:10px">
          <button class="btn link" data-action="sel-all" type="button">Marcar todas</button>
          <button class="btn link" data-action="sel-none" type="button">Desmarcar todas</button>
        </div>
        <div class="sections">${sectionRows}</div>
        <div class="legend">
          ${Object.entries(RATINGS).map(([k, r]) => `<span class="legend-item"><i class="swatch" style="background:${r.color}"></i>${r.label} ${totals[k]}</span>`).join('')}
          <span class="legend-item"><i class="swatch" style="background:var(--line)"></i>Não estudado ${totals.novo}</span>
        </div>
        <div class="options">
          <label><input type="checkbox" id="opt-shuffle" checked> Embaralhar</label>
          <label><input type="checkbox" id="opt-weak" ${totals.again + totals.hard ? '' : 'disabled'}> Só os que marquei “De novo” ou “Difícil”</label>
        </div>
        <div class="row">
          <button class="btn primary" data-action="study" type="button">Estudar cartões</button>
          <button class="btn" data-action="table" type="button">Ver e editar cartões</button>
          <button class="btn" data-action="add-card" type="button">＋ Adicionar cartão</button>
        </div>
      </div>`;

    const foot = `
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

      <div class="deck-foot">
        <span class="muted small">${deck.fileName
          ? `Arquivo: ${esc(deck.fileName)} · importado em ${fmtDate(FlashSRS.dateOf(Date.parse(deck.pdfAt || deck.importedAt)))}`
          : `Cartões criados por você · desde ${fmtDate(FlashSRS.dateOf(Date.parse(deck.importedAt)))}`}${manualCount && deck.fileName ? ` · ${plural(manualCount, 'cartão criado', 'cartões criados')} por você` : ''}</span>
        ${deck.fileName ? '' : '<button class="btn link" data-action="pick" type="button">⤒ Importar PDF de flashcards</button>'}
        <button class="btn link danger" data-action="delete-deck" data-id="${esc(deck.id)}" type="button">Excluir estes flashcards</button>
      </div>`;

    if (!sections.length) {
      // Baralho sem cartões (todos foram excluídos): oferece criar ou importar
      const empty = `
      <div class="empty-state">
        <h2>Ainda não há cartões neste assunto</h2>
        <p>Crie os cartões escrevendo a frente e o verso${deck.fileName ? '' : ' ou importe um PDF de flashcards'}.</p>
        <div class="row" style="justify-content:center">
          <button class="btn primary" data-action="add-card" type="button">＋ Adicionar cartão</button>
          ${deck.fileName ? '' : '<button class="btn" data-action="pick" type="button">Importar PDF</button>'}
        </div>
      </div>`;
      return renderDashboard({ subtitle: deck.fileName ? deck.title : '', middle: empty, foot });
    }

    // Mesmo painel de informações da disciplina, só com os cartões deste assunto
    renderDashboard({ subtitle: deck.fileName ? deck.title : '', middle, foot, after: bindSections });
  }

  function bindSections() {
    const deck = db.decks[ui.deckId];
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
    else if (weakOnly) cards = cards.filter((c) => ['again', 'hard'].includes(FlashSRS.normRating(deck.ratings[c.id]?.r)));
    if (!cards.length) { alert('Nenhum cartão para estudar com esses filtros.'); return; }
    if (doShuffle) cards = shuffle(cards);
    startSession(cards.map((c) => ({ ...c, deckId: ui.deckId })), 'deck');
  }

  /**
   * Sessão com cartões de um ou vários assuntos; cada cartão leva o deckId de origem.
   * Como no Anki, o cartão em aprendizado volta na mesma sessão quando chega a hora da etapa
   * (1 min, 10 min…). Sem outros cartões para mostrar, ele é antecipado em até 20 min.
   */
  function startSession(cards, returnTo) {
    const now = Date.now();
    const queue = [];
    const learning = [];
    for (const c of cards) {
      const st = db.decks[c.deckId] && db.decks[c.deckId].srs[c.id];
      // Cartão em aprendizado que ainda não chegou a hora: espera a vez dele
      if (FlashSRS.inLearning(st) && st.due > now) learning.push({ card: c, due: st.due });
      else queue.push(c);
    }
    session = { queue, pos: 0, learning, current: null, flipped: false, results: {}, answers: 0, total: cards.length, returnTo };
    nextCard();
    go('study');
  }

  /** Escolhe o próximo cartão: aprendizado que venceu → fila → aprendizado antecipado (até 20 min). */
  function nextCard() {
    const now = Date.now();
    const ahead = FlashSRS.CONF.learnAheadMin * 60000;
    session.learning.sort((a, b) => a.due - b.due);
    const first = session.learning[0];
    if (first && first.due <= now) session.current = session.learning.shift().card;
    else if (session.pos < session.queue.length) session.current = session.queue[session.pos++];
    else if (first && first.due <= now + ahead) session.current = session.learning.shift().card;
    else session.current = null;
    session.flipped = false;
  }

  /** Sai da sessão de volta de onde ela começou (painel da disciplina ou PDF). */
  function leaveStudy() {
    const to = session && session.returnTo === 'dashboard' && ui.discId ? 'dashboard' : 'deck';
    go(to);
  }

  // Chave do resultado na sessão: o mesmo id de cartão pode existir em PDFs diferentes
  const resKey = (card) => card.deckId + '|' + card.id;

  function renderCard() {
    if (!session) return leaveStudy();
    const card = session.current;
    if (!card) return renderSummary();
    const done = Object.keys(session.results).length;
    const inLearn = session.learning.length + (FlashSRS.inLearning(db.decks[card.deckId] && db.decks[card.deckId].srs[card.id]) ? 1 : 0);
    const [hFront, hBack] = card.section.headers;
    app.innerHTML = `<div class="study">
      <div class="study-top">
        <button class="btn link" data-action="back" type="button">← Voltar</button>
        <span class="row" style="gap:4px">
          <button class="btn link" data-action="edit-current" type="button" title="Editar frente e verso deste cartão numa janela">✎ Editar os dois lados</button>
          <span>${done} de ${session.total}${inLearn ? ` · <span class="learn-count" title="Cartões em aprendizado nesta sessão: voltam depois de 1 ou 10 min">${inLearn} em aprendizado</span>` : ''}</span>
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
      <div class="keys"><kbd>Espaço</kbd> virar e depois “Bom” · <kbd>1</kbd> de novo · <kbd>2</kbd> difícil · <kbd>3</kbd> bom · <kbd>4</kbd> fácil · <kbd>E</kbd> editar · <kbd>Esc</kbd> sair</div>
    </div>`;
    renderActions();
  }

  function renderActions() {
    // Tira o foco dos botões para que Espaço/Enter não acionem um botão e o atalho ao mesmo tempo
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const box = document.getElementById('actions');
    if (!session.flipped) {
      box.innerHTML = '<button class="btn primary" data-action="flip" type="button">Mostrar resposta</button>';
      return;
    }
    // Como no Anki, cada botão mostra quando o cartão volta
    const card = session.current;
    const deck = db.decks[card.deckId];
    const next = FlashSRS.preview(deck && deck.srs[card.id]);
    box.innerHTML = Object.entries(RATINGS).map(([k, r]) =>
      `<button class="rate ${r.cls}" data-action="rate" data-r="${k}" type="button" aria-label="${r.label}: volta em ${next[k]}">
        <small class="ivl">${next[k]}</small>${r.label}</button>`).join('');
  }

  function flip() {
    if (session.editing) return; // editando um lado: o cartão não vira
    session.flipped = !session.flipped;
    document.getElementById('flash').classList.toggle('flipped', session.flipped);
    renderActions();
  }

  function rate(r) {
    if (session.editing) return;
    const card = session.current;
    if (!card || !RATINGS[r]) return;
    const deck = db.decks[card.deckId];
    const key = resKey(card);
    // Como no Anki, toda resposta conta para a agenda (inclusive as etapas de aprendizado)
    if (deck) {
      const st = FlashSRS.recordReview(deck, card.id, r);
      if (!deck.studyDays.includes(today())) deck.studyDays.push(today());
      persist();
      if (FlashSRS.inLearning(st)) session.learning.push({ card, due: st.due });
    }
    if (!(key in session.results)) session.results[key] = r; // resumo: primeira resposta de cada cartão
    session.answers++;
    nextCard();
    renderCard();
  }

  function renderSummary() {
    const res = Object.values(session.results);
    const count = (k) => res.filter((x) => x === k).length;
    session.finished = true;
    const backLabel = session.returnTo === 'dashboard' ? 'Voltar ao painel' : 'Voltar aos flashcards';
    // Cartões em aprendizado que voltam daqui a mais de 20 min
    const waiting = session.learning.slice().sort((a, b) => a.due - b.due);
    const at = waiting.length && new Date(waiting[0].due).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    app.innerHTML = `
      <div class="summary">
        <h1>${session.answers ? 'Sessão concluída' : 'Nada para estudar agora'}</h1>
        ${session.answers ? `<p class="muted">${plural(Object.keys(session.results).length, 'cartão estudado', 'cartões estudados')} · ${plural(session.answers, 'resposta', 'respostas')}</p>` : ''}
        <div class="stats">
          ${Object.entries(RATINGS).map(([k, r]) => `<div class="stat"><b>${count(k)}</b><span class="stat-key"><i class="swatch" style="background:${r.color}"></i>${r.label}</span></div>`).join('')}
        </div>
        <p class="muted small">Primeira resposta de cada cartão nesta sessão.</p>
        ${waiting.length ? `<p class="note">${plural(waiting.length, 'cartão continua', 'cartões continuam')} em aprendizado e ${waiting.length === 1 ? 'volta' : 'voltam'} a partir das ${at}. ${waiting.length === 1 ? 'Ele aparece' : 'Eles aparecem'} em “Para revisar”.</p>` : ''}
        <div class="row" style="justify-content:center">
          <button class="btn primary" data-action="back" type="button">${backLabel}</button>
        </div>
      </div>`;
  }

  /* =================== Tabelas no formato do PDF =================== */
  const editedTag = (c) => (c.orig ? ' <span class="tag-edited" title="Texto alterado por você">editado</span>' : '');

  function tableRowHtml(section, c) {
    return `<tr data-card="${esc(c.id)}">
      <td data-label="${esc(section.headers[0])}">${c.num ? esc(c.num) + '. ' : ''}${esc(c.front)}${editedTag(c)}${c.manual ? ' <span class="tag-edited tag-manual" title="Cartão criado por você">seu</span>' : ''}</td>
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
      <div class="table-intro">
        <p class="note">Use o ✎ de cada linha para corrigir ou excluir um cartão.</p>
        <button class="btn primary" data-action="add-card" type="button">＋ Adicionar cartão</button>
      </div>
      <div id="tables" class="hide-answers">
        ${deck.sections.length ? '' : '<p class="muted">Ainda não há cartões neste assunto.</p>'}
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
      card.editedAt = Date.now(); // na sincronização, vale a edição mais recente
      // Voltou a ser igual ao PDF: deixa de contar como editado
      if (card.orig.front === f && card.orig.back === b) delete card.orig;
      persist();
    }
    return null;
  }

  /** Abre a janela de edição da frente e do verso. onSaved(card) é chamado depois de salvar. */
  function openCardEditor(deckId, cardId, onSaved, onDeleted) {
    const deck = db.decks[deckId];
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
            ${onDeleted ? '<button type="button" class="btn link danger" data-edit="delete">Excluir cartão</button>' : ''}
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
      if (btn.dataset.edit === 'delete') {
        if (!confirm('Excluir este cartão e o histórico de estudo dele?')) return;
        deleteCard(deckId, card.id);
        close();
        onDeleted(card);
      }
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
    const deckId = session.current && session.current.deckId;
    const copies = [session.current, ...session.queue, ...session.learning.map((l) => l.card)];
    copies.forEach((q) => { if (q && q.id === card.id && q.deckId === deckId) { q.front = card.front; q.back = card.back; } });
  }

  function editCurrentCard() {
    const current = session && session.current;
    if (!current) return;
    session.editing = null;
    openCardEditor(current.deckId, current.id, (card) => {
      syncSessionCard(card);
      renderCard();
    });
  }

  /* ----- Edição no próprio cartão (frente ou verso, no lugar do texto) ----- */
  function startInlineEdit(side) {
    const current = session && session.current;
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
    const current = session.current;
    const found = db.decks[current.deckId] && findCard(db.decks[current.deckId], current.id);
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
    const onDeleted = () => {
      const y = window.scrollY;
      render();
      window.scrollTo(0, y);
    };
    openCardEditor(ui.deckId, cardId, (card) => {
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
    }, onDeleted);
  }

  /* =================== Cartões criados à mão =================== */
  const MANUAL_SECTION = 'Meus cartões';

  /** Seções novas (a partir de deck.sections[base]) entram na seleção de estudo, se houver uma. */
  function selectNewSections(deck, base) {
    if (!Array.isArray(deck.selected)) return;
    const study = studySections(deck);
    deck.sections.slice(base).forEach((sec) => {
      const i = study.indexOf(sec);
      if (i >= 0 && !deck.selected.includes(i)) deck.selected.push(i);
    });
  }

  /** Baralho do assunto; se ainda não houver (nem PDF nem cartões), cria um vazio. */
  function ensureDeck(assuntoId) {
    const loc = locate(assuntoId);
    const existing = decksOf(loc.assunto);
    if (existing.length) return db.decks[existing[0]];
    const id = uid();
    loc.assunto.decks = [id];
    db.decks[id] = {
      id,
      fileName: null,
      fileSize: 0,
      title: loc.assunto.nome,
      subtitle: '',
      sections: [],
      importedAt: new Date().toISOString(),
      ratings: {},
      srs: {},
      log: [],
      studyDays: [],
      selected: null,
    };
    return db.decks[id];
  }

  /** Exclui um cartão (fica registrado para a exclusão valer também nos outros aparelhos). */
  function deleteCard(deckId, cardId) {
    const deck = db.decks[deckId];
    const found = deck && findCard(deck, cardId);
    if (!found) return;
    const { section } = found;
    section.cards = section.cards.filter((c) => c.id !== cardId);
    delete deck.srs[cardId];
    delete deck.ratings[cardId];
    db.deleted[deckId + ':' + cardId] = Date.now();
    if (!section.cards.length) {
      // Seção vazia sai da lista; a seleção de estudo é por posição, então é refeita
      const study = studySections(deck);
      const gone = study.indexOf(section);
      deck.sections = deck.sections.filter((s) => s !== section);
      if (Array.isArray(deck.selected) && gone >= 0) {
        deck.selected = deck.selected.filter((i) => i !== gone).map((i) => (i > gone ? i - 1 : i));
      }
    }
    persist();
  }

  /**
   * Janela para escrever cartões novos no assunto aberto. Fica aberta depois de salvar,
   * para escrever vários em seguida; ao fechar, a tela é atualizada.
   */
  function openCardAdder() {
    const assuntoId = ui.assuntoId || (ui.deckId && locateDeck(ui.deckId) && locateDeck(ui.deckId).assunto.id);
    const loc = assuntoId && locate(assuntoId);
    if (!loc) return;
    const existingDeck = decksOf(loc.assunto).map((id) => db.decks[id])[0] || null;
    const sections = existingDeck ? studySections(existingDeck) : [];
    const returnFocus = document.activeElement;
    let added = 0;

    // Seção sugerida: a última usada neste baralho, senão "Meus cartões"
    const lastTitle = (existingDeck && existingDeck.lastAddSection) || MANUAL_SECTION;
    let preset = sections.findIndex((s) => s.title === lastTitle);
    if (preset < 0) preset = sections.findIndex((s) => s.title === MANUAL_SECTION);
    const options = sections.map((s, i) =>
      `<option value="${i}" ${i === preset ? 'selected' : ''}>${esc(s.title)} (${plural(s.cards.length, 'cartão', 'cartões')})</option>`).join('');

    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="add-title">
        <h2 id="add-title">Novo cartão</h2>
        <div class="modal-sub">${esc(loc.disciplina.nome)} · ${esc(loc.assunto.nome)}</div>
        <form id="add-form" novalidate>
          ${sections.length ? `
          <label for="add-section">Seção</label>
          <select id="add-section">
            ${options}
            <option value="new" ${preset < 0 ? 'selected' : ''}>＋ Nova seção…</option>
          </select>` : ''}
          <div id="add-new-wrap" ${sections.length && preset >= 0 ? 'hidden' : ''}>
            <label for="add-new-section">${sections.length ? 'Nome da nova seção' : 'Seção (opcional)'}</label>
            <input id="add-new-section" type="text" maxlength="120" value="${esc(MANUAL_SECTION)}">
          </div>
          <label for="add-front" id="add-front-label">Frente</label>
          <textarea id="add-front" rows="2" placeholder="Pergunta ou termo"></textarea>
          <label for="add-back" id="add-back-label">Verso</label>
          <textarea id="add-back" rows="3" placeholder="Resposta"></textarea>
          <div class="modal-error" id="add-error" role="alert" hidden></div>
          <div class="modal-ok" id="add-ok" role="status" hidden></div>
          <div class="modal-actions">
            <span class="spacer"></span>
            <button type="button" class="btn" data-add="close">Fechar</button>
            <button type="submit" class="btn primary">Salvar cartão</button>
          </div>
          <p class="modal-hint muted small">${isTouch() ? 'Depois de salvar, a janela continua aberta para o próximo cartão.' : 'Ctrl+Enter salva. A janela continua aberta para o próximo cartão.'}</p>
        </form>
      </div>`;
    document.body.appendChild(wrap);
    document.body.classList.add('modal-open');

    const $ = (sel) => wrap.querySelector(sel);
    const front = $('#add-front'), back = $('#add-back'), error = $('#add-error'), ok = $('#add-ok');
    const select = $('#add-section'), newWrap = $('#add-new-wrap'), newName = $('#add-new-section');
    const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, window.innerHeight * 0.3) + 'px'; };
    [front, back].forEach((ta) => ta.addEventListener('input', () => { grow(ta); ok.hidden = true; }));

    // Os rótulos acompanham os títulos das colunas da seção escolhida (ex.: Pergunta / Resposta)
    const syncLabels = () => {
      const sec = select && select.value !== 'new' ? sections[+select.value] : null;
      $('#add-front-label').textContent = sec ? sec.headers[0] : 'Frente';
      $('#add-back-label').textContent = sec ? sec.headers[1] : 'Verso';
      if (select) newWrap.hidden = select.value !== 'new';
    };
    if (select) select.addEventListener('change', () => { syncLabels(); if (select.value === 'new') newName.select(); });
    syncLabels();

    const close = () => {
      if ((normalizeText(front.value) || normalizeText(back.value)) &&
        !confirm('O cartão que você está escrevendo ainda não foi salvo. Fechar mesmo assim?')) return;
      wrap.remove();
      document.body.classList.remove('modal-open');
      if (added) {
        const y = window.scrollY;
        render();
        window.scrollTo(0, y);
      } else if (returnFocus && returnFocus.focus) returnFocus.focus();
    };

    const save = () => {
      const f = normalizeText(front.value), b = normalizeText(back.value);
      if (!f || !b) {
        error.textContent = 'Preencha a frente e o verso do cartão.';
        error.hidden = false;
        ok.hidden = true;
        (f ? back : front).focus();
        return;
      }
      const deck = ensureDeck(loc.assunto.id);
      let section;
      if (select && select.value !== 'new') section = sections[+select.value];
      else {
        const title = normalizeText(newName.value) || MANUAL_SECTION;
        section = studySections(deck).find((s) => s.title.toLowerCase() === title.toLowerCase());
        if (!section) {
          section = { id: 'm' + uid(), title, headers: ['Frente', 'Verso'], cards: [], notes: [], manual: true };
          const base = deck.sections.length;
          deck.sections.push(section);
          selectNewSections(deck, base);
          // A partir de agora a seção aparece na lista, já escolhida
          if (select) {
            sections.push(section);
            const opt = new Option(`${title} (0 cartões)`, String(sections.length - 1));
            select.insertBefore(opt, select.querySelector('option[value="new"]'));
            select.value = opt.value;
            syncLabels();
          }
        }
      }
      section.cards.push({ id: 'm' + uid(), front: f, back: b, manual: true, createdAt: Date.now() });
      deck.lastAddSection = section.title;
      persist();
      added++;
      if (select) {
        const opt = select.querySelector(`option[value="${sections.indexOf(section)}"]`);
        if (opt) opt.textContent = `${section.title} (${plural(section.cards.length, 'cartão', 'cartões')})`;
      }
      front.value = '';
      back.value = '';
      [front, back].forEach(grow);
      error.hidden = true;
      ok.textContent = `✓ Cartão salvo em “${section.title}”${added > 1 ? ` (${added} nesta janela)` : ''}. Escreva o próximo ou feche a janela.`;
      ok.hidden = false;
      front.focus();
    };

    $('#add-form').addEventListener('submit', (e) => { e.preventDefault(); save(); });
    wrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-add]');
      if (btn && btn.dataset.add === 'close') close();
    });
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
      else if (e.key === 'Tab') {
        const items = [...wrap.querySelectorAll('select, input:not([hidden]), textarea, button')].filter((x) => x.offsetParent);
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
    if (!isTouch()) front.focus();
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
      if (!confirm('Importar este backup? Os concursos, flashcards e o histórico da sua conta (em todos os aparelhos) serão substituídos pelos do arquivo.')) return;
      Object.keys(db).forEach((k) => delete db[k]);
      Object.assign(db, data, { ui: data.ui || { expanded: [] } });
      db.deleted = db.deleted || {};
      expanded.clear();
      db.ui.expanded.forEach((id) => expanded.add(id));
      persist();
      go('home', { assuntoId: null, deckId: null });
    } catch (err) {
      alert('Não foi possível importar o backup: ' + err.message);
    }
  });

  /* =================== Sincronização =================== */
  const syncPayload = () => ({ concursos: db.concursos, decks: db.decks, deleted: db.deleted, savedAt: db.savedAt || 0 });

  function scheduleSync(delay) {
    if (!CAN_SYNC || syncState === 'unavailable') return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, delay);
  }

  function setSync(state) {
    if (state === syncState) return;
    syncState = state;
    const el = document.getElementById('sync-status');
    if (el) el.outerHTML = syncStatusHtml();
  }

  function syncStatusHtml() {
    if (!CAN_SYNC) return '';
    const s = {
      idle: ['', 'Conectando à sua conta…'],
      checking: ['', 'Buscando atualizações…'],
      saving: ['', 'Salvando na sua conta…'],
      ok: ['ok', '✓ Sincronizado com a sua conta'],
      offline: ['warn', 'Sem internet: as mudanças ficam neste aparelho e serão enviadas quando a conexão voltar.'],
      error: ['warn', 'Não foi possível sincronizar agora. O app tenta de novo sozinho.'],
      toolarge: ['warn', 'Os dados passaram do limite de envio. Eles continuam salvos neste aparelho.'],
      unavailable: ['warn', 'Sincronização desligada: o servidor ainda não tem banco de dados configurado. Os dados ficam só neste aparelho.'],
    }[syncState] || ['', ''];
    const pending = syncMeta.dirty && ['ok', 'checking', 'idle'].includes(syncState) ? ' · mudanças a enviar' : '';
    return `<div class="sync-status ${s[0]}" id="sync-status" role="status">${esc(s[1] + pending)}</div>`;
  }

  /** Troca os dados deste aparelho pelos recebidos (mantém o que é só deste aparelho, como o menu aberto). */
  function replaceData(next) {
    db.concursos = next.concursos || [];
    db.decks = next.decks || {};
    db.deleted = next.deleted || {};
    db.savedAt = next.savedAt || 0;
    Object.values(db.decks).forEach((d) => FlashSRS.migrateDeck(d));
    saveLocal();
    // Atualiza a tela sem atrapalhar quem está estudando ou editando
    const busy = ui.view === 'study' || ui.editing || document.body.classList.contains('modal-open');
    if (busy) { if (!ui.editing) renderSidebar(); }
    else render();
  }

  /** Envia as mudanças deste aparelho ou busca as do servidor. */
  async function syncNow() {
    if (!CAN_SYNC || syncBusy || syncState === 'unavailable') return;
    clearTimeout(syncTimer);
    if (!navigator.onLine) { setSync('offline'); return; }
    syncBusy = true;
    let retryIn = 0;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!syncMeta.dirty) {
          setSync(syncState === 'ok' ? 'ok' : 'checking');
          const res = await fetch('/api/data', { cache: 'no-store', credentials: 'same-origin' });
          if (await handleSyncError(res)) return;
          const cur = await res.json();
          // Só troca os dados se outro aparelho salvou algo (e se nada mudou aqui enquanto isso)
          if (cur.rev !== syncMeta.rev && !syncMeta.dirty) {
            if (cur.data) replaceData(cur.data);
            syncMeta.rev = cur.rev;
            saveMeta();
          }
          break;
        }
        setSync('saving');
        const seq = changeSeq;
        const res = await fetch('/api/data', {
          method: 'PUT', cache: 'no-store', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ baseRev: syncMeta.rev, data: syncPayload() }),
        });
        if (res.status === 409) {
          // Outro aparelho salvou antes: junta as duas versões e envia de novo
          const cur = await res.json();
          if (cur.data) replaceData(FlashSync.merge(syncPayload(), cur.data));
          syncMeta.rev = cur.rev;
          saveMeta();
          continue;
        }
        if (await handleSyncError(res)) return;
        const { rev } = await res.json();
        syncMeta.rev = rev;
        if (seq === changeSeq) syncMeta.dirty = false; // se mudou algo durante o envio, envia de novo
        saveMeta();
        if (!syncMeta.dirty) break;
      }
      setSync('ok');
    } catch (err) {
      console.warn('Sincronização:', err);
      setSync(navigator.onLine ? 'error' : 'offline');
      retryIn = 20000;
    } finally {
      syncBusy = false;
    }
    if (retryIn) scheduleSync(retryIn);
    else if (syncMeta.dirty) scheduleSync(1500);
  }

  /** Trata as respostas de erro do servidor. Devolve true se a sincronização deve parar aqui. */
  async function handleSyncError(res) {
    if (res.ok) return false;
    if (res.status === 401) { location.href = '/login'; return true; }
    if (res.status === 503) { setSync('unavailable'); return true; }
    if (res.status === 413) { setSync('toolarge'); return true; }
    throw new Error('HTTP ' + res.status);
  }

  if (CAN_SYNC) {
    window.addEventListener('online', () => syncNow());
    window.addEventListener('offline', () => setSync('offline'));
    document.addEventListener('visibilitychange', () => {
      // Ao voltar para o app, busca o que foi feito no outro aparelho; ao sair, envia o que falta
      if (document.visibilityState === 'visible' || syncMeta.dirty) syncNow();
    });
    // Com o app aberto nos dois aparelhos, confere de tempos em tempos
    setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 60000);
  }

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
      case 'toggle-sidebar': toggleSidebar(); break;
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
      case 'open-assunto': openAssunto(id); break;
      case 'open-deck': go('deck', { deckId: id }); break;
      case 'delete-deck': deleteDeck(id); break;
      case 'back-assunto': backFromDeck(); break;
      case 'pick': fileInput.click(); break;
      case 'add-card': openCardAdder(); break;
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
      case 'back': if (ui.view === 'study') leaveStudy(); else go('deck'); break;
      case 'open-disc': openDisciplina(id, !!el.closest('#sidebar')); break;
      case 'dash-range': ui.dashRange = Number(el.dataset.range) || 30; render(); break;
      case 'dash-review': startDashSession((it, t) => isDue(it, t)); break;
      case 'dash-review-assunto': startDashSession((it, t) => it.assuntoId === id && isDue(it, t)); break;
      case 'dash-new': startDashSession((it) => !(it.deck.srs && it.deck.srs[it.card.id]), { order: 'pdf', newLimit: true }); break;
      case 'dash-new-extra': startDashSession((it) => !(it.deck.srs && it.deck.srs[it.card.id]), { order: 'pdf' }); break;
      case 'dash-all': startDashSession(() => true, { order: 'shuffle' }); break;
      case 'dash-attention': {
        const st = FlashSRS.computeStats(dashScope().items, { rangeDays: 7 });
        const keys = new Set(st.attention.map((it) => it.deckId + '|' + it.card.id));
        startDashSession((it) => keys.has(it.deckId + '|' + it.card.id), { order: 'shuffle' });
        break;
      }
    }
  });

  /* ----- Esconder e mostrar o menu lateral ----- */
  // Telas grandes: o menu fica fixo ao lado e pode ser escondido (a escolha fica salva no aparelho).
  // Celular e tablet em pé: o menu é uma gaveta que abre por cima do conteúdo.
  const wide = matchMedia('(min-width: 901px)');
  const HIDE_KEY = 'flashcards.sidebarHidden';
  const menuBtn = document.querySelector('.menu-btn');
  if (localStorage.getItem(HIDE_KEY) === '1') document.body.classList.add('sidebar-hidden');

  function toggleSidebar() {
    if (wide.matches) {
      const hidden = document.body.classList.toggle('sidebar-hidden');
      localStorage.setItem(HIDE_KEY, hidden ? '1' : '0');
    } else {
      document.body.classList.toggle('sidebar-open');
    }
  }

  /** Mantém o rótulo do botão ☰ de acordo com o estado do menu (para leitores de tela e dica). */
  function syncMenuBtn() {
    const visible = wide.matches
      ? !document.body.classList.contains('sidebar-hidden')
      : document.body.classList.contains('sidebar-open');
    const label = wide.matches
      ? (visible ? 'Esconder menu' : 'Mostrar menu')
      : (visible ? 'Fechar menu' : 'Abrir menu');
    menuBtn.setAttribute('aria-expanded', String(visible));
    menuBtn.setAttribute('aria-label', label);
    menuBtn.title = label;
    // Menu escondido não deve receber foco pelo Tab
    sidebar.inert = !visible;
  }
  menuBtn.setAttribute('aria-controls', 'sidebar');
  new MutationObserver(syncMenuBtn).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  syncMenuBtn();

  // Ao girar o tablet ou aumentar a janela, a gaveta aberta deixa de fazer sentido
  wide.addEventListener('change', (e) => {
    if (e.matches) document.body.classList.remove('sidebar-open');
    syncMenuBtn();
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
    // Como no Anki: Espaço/Enter mostra a resposta e, com a resposta à mostra, responde "Bom"
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (session.flipped) rate('good'); else flip(); }
    else if (e.key === 'Escape') leaveStudy();
    else if (session.flipped) {
      const r = Object.entries(RATINGS).find(([, v]) => v.key === e.key);
      if (r) rate(r[0]);
    }
  });

  renderUserBox();
  render();
  if (CAN_SYNC) syncNow();
})();
