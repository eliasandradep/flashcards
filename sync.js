/*
 * Junta duas versões dos dados (deste aparelho e do servidor) quando as duas mudaram
 * desde a última sincronização — por exemplo, estudou no celular sem internet e no computador.
 *
 * Regras:
 *   - Concursos, disciplinas e assuntos: une as duas árvores pelo id. A ordem e os nomes vêm da
 *     versão salva por último; itens criados só de um lado entram no fim da lista.
 *   - Exclusões ficam registradas em data.deleted ({ id: quando }) e valem para os dois lados.
 *   - Flashcards: une a agenda de revisão e o histórico dos dois lados. Para cada cartão,
 *     vale a avaliação mais recente; o texto editado mais recentemente prevalece.
 *   - Cartões criados de um lado só entram no outro; cartões excluídos (data.deleted com a chave
 *     "deckId:cardId") saem dos dois.
 *
 * Dados sincronizados: { concursos, decks, deleted, savedAt }  (db.ui é de cada aparelho).
 */
(function (root) {
  'use strict';

  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

  /** Fica com o registro mais recente ({ t }) de cada chave. */
  function newest(a = {}, b = {}) {
    const out = { ...clone(a) };
    for (const [k, v] of Object.entries(b || {})) {
      if (!out[k] || (v && (v.t || 0) > (out[k].t || 0))) out[k] = clone(v);
    }
    return out;
  }

  const sectionKey = (s) => s.id || 't:' + s.title;

  function mergeDeck(w, l, cardGone) {
    const deck = clone(w);
    // Um dos lados importou o PDF depois de criar cartões à mão: fica com os dados do arquivo
    if (!deck.fileName && l.fileName) {
      for (const k of ['fileName', 'fileSize', 'title', 'subtitle', 'pdfAt']) if (k in l) deck[k] = l[k];
    }
    // Cartões que só existem do outro lado (criados lá) entram na mesma seção
    const have = new Set();
    for (const s of deck.sections || []) for (const c of s.cards || []) have.add(c.id);
    for (const ls of l.sections || []) {
      const extra = (ls.cards || []).filter((c) => !have.has(c.id) && !cardGone(c.id));
      if (!extra.length) continue;
      let target = (deck.sections || []).find((s) => sectionKey(s) === sectionKey(ls));
      if (!target) {
        target = { ...clone(ls), cards: [] };
        deck.sections = deck.sections || [];
        deck.sections.push(target);
      }
      target.cards.push(...clone(extra));
    }
    // Cartões excluídos em qualquer lado saem; seções que ficaram vazias também
    deck.sections = (deck.sections || [])
      .map((s) => ({ ...s, cards: (s.cards || []).filter((c) => !cardGone(c.id)) }))
      .filter((s) => s.cards.length);
    // Texto dos cartões: vale a edição mais recente
    const other = new Map();
    for (const s of l.sections || []) for (const c of s.cards || []) other.set(c.id, c);
    for (const s of deck.sections || []) {
      for (const c of s.cards || []) {
        const o = other.get(c.id);
        if (o && (o.editedAt || 0) > (c.editedAt || 0)) {
          c.front = o.front;
          c.back = o.back;
          c.editedAt = o.editedAt;
          if (o.orig) c.orig = clone(o.orig); else delete c.orig;
        }
      }
    }
    deck.srs = newest(w.srs, l.srs);
    deck.ratings = newest(w.ratings, l.ratings);
    const seen = new Set();
    deck.log = [...(w.log || []), ...(l.log || [])]
      .filter((e) => { const k = e.join('|'); if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a[0] - b[0]);
    deck.studyDays = [...new Set([...(w.studyDays || []), ...(l.studyDays || [])])].sort();
    return deck;
  }

  /**
   * local e remote: { concursos, decks, deleted, savedAt }.
   * Devolve a versão unida (nova, sem alterar as de entrada).
   */
  function merge(local, remote) {
    if (!remote) return clone(local);
    if (!local) return clone(remote);
    // A versão salva por último decide a ordem e os nomes
    const [W, L] = (remote.savedAt || 0) >= (local.savedAt || 0) ? [remote, local] : [local, remote];
    const deleted = { ...(L.deleted || {}), ...(W.deleted || {}) };
    const gone = (id) => Object.prototype.hasOwnProperty.call(deleted, id);

    const list = (w = [], l = [], fn) => {
      const byId = new Map((l || []).map((x) => [x.id, x]));
      const inW = new Set((w || []).map((x) => x.id));
      const out = (w || []).filter((x) => !gone(x.id)).map((x) => fn(x, byId.get(x.id)));
      for (const x of l || []) if (!inW.has(x.id) && !gone(x.id)) out.push(fn(x, null));
      return out;
    };
    const assunto = (w, l) => ({
      ...clone(w),
      decks: [...new Set([...(w.decks || []), ...((l && l.decks) || [])])].filter((id) => !gone(id)),
    });
    const disciplina = (w, l) => ({ ...clone(w), assuntos: list(w.assuntos, l && l.assuntos, assunto) });
    const concurso = (w, l) => ({ ...clone(w), disciplinas: list(w.disciplinas, l && l.disciplinas, disciplina) });
    const concursos = list(W.concursos, L.concursos, concurso);

    const decks = {};
    const ids = new Set([...Object.keys(W.decks || {}), ...Object.keys(L.decks || {})]);
    for (const id of ids) {
      if (gone(id)) continue;
      const w = (W.decks || {})[id], l = (L.decks || {})[id];
      decks[id] = w && l ? mergeDeck(w, l, (cardId) => gone(id + ':' + cardId)) : clone(w || l);
    }
    // Assunto não aponta para PDF que não existe
    for (const c of concursos) for (const d of c.disciplinas) for (const a of d.assuntos) {
      a.decks = a.decks.filter((id) => decks[id]);
    }

    return { concursos, decks, deleted, savedAt: Math.max(W.savedAt || 0, L.savedAt || 0) };
  }

  const api = { merge };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FlashSync = api;
})(typeof window !== 'undefined' ? window : globalThis);
