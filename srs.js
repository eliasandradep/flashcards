/*
 * Agenda de revisão espaçada e estatísticas de estudo.
 *
 * Cada cartão estudado tem um nível. O nível define em quantos dias ele volta para revisão,
 * seguindo o plano de revisão espaçada do PDF (1, 3, 7, 15, 30 dias) e mais 60 dias:
 *   Difícil → nível 0: revisar amanhã
 *   Médio   → no máximo nível 1: revisar em até 3 dias (cartão novo: amanhã)
 *   Fácil   → sobe um nível: 3 → 7 → 15 → 30 → 60 dias
 * Um cartão é considerado dominado a partir do nível 3 (intervalo de 15 dias ou mais).
 *
 * Por baralho (deck) ficam guardados:
 *   deck.srs[cardId] = { l: nível, d: 'AAAA-MM-DD' (próxima revisão), n: revisões, e: erros, t: última vez, r: última avaliação }
 *   deck.log = [[timestamp, cardId, 1|2|3], ...]  (1 fácil, 2 médio, 3 difícil) — histórico para os gráficos
 */
(function (root) {
  'use strict';

  const INTERVALS = [1, 3, 7, 15, 30, 60];
  const MASTERED = 3;
  const CODE = { facil: 1, medio: 2, dificil: 3 };
  const NAME = { 1: 'facil', 2: 'medio', 3: 'dificil' };
  const LOG_DAYS = 400; // histórico mais antigo que isso é descartado

  /* ---------- Datas (sempre no fuso do aparelho) ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const dateOf = (t) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const today = () => dateOf(Date.now());
  const parse = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d, 12); };
  const addDays = (iso, n) => { const d = parse(iso); d.setDate(d.getDate() + n); return dateOf(d.getTime()); };
  const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 864e5);

  /* ---------- Agenda ---------- */
  function nextLevel(prev, r) {
    if (r === 'dificil') return 0;
    if (r === 'medio') return prev == null ? 0 : Math.min(prev, 1);
    return prev == null ? 1 : Math.min(prev + 1, INTERVALS.length - 1);
  }

  function applyReview(state, r, t) {
    const l = nextLevel(state ? state.l : null, r);
    return {
      l,
      d: addDays(dateOf(t), INTERVALS[l]),
      n: ((state && state.n) || 0) + 1,
      e: ((state && state.e) || 0) + (r === 'dificil' ? 1 : 0),
      t,
      r,
    };
  }

  /** Registra uma avaliação: atualiza a agenda do cartão e o histórico. */
  function recordReview(deck, cardId, r, t = Date.now()) {
    if (!CODE[r]) return;
    deck.srs = deck.srs || {};
    deck.log = deck.log || [];
    deck.ratings = deck.ratings || {};
    deck.srs[cardId] = applyReview(deck.srs[cardId], r, t);
    deck.log.push([t, cardId, CODE[r]]);
    deck.ratings[cardId] = { r, t };
    if (deck.log.length % 200 === 0) {
      const min = Date.now() - LOG_DAYS * 864e5;
      deck.log = deck.log.filter((e) => e[0] >= min);
    }
  }

  /** Dados de antes do dashboard só tinham a última avaliação: monta a agenda a partir dela. */
  function migrateDeck(deck) {
    if (deck.srs && deck.log) return false;
    deck.srs = {};
    deck.log = [];
    Object.entries(deck.ratings || {})
      .filter(([, v]) => v && CODE[v.r])
      .sort((a, b) => a[1].t - b[1].t)
      .forEach(([id, v]) => {
        deck.srs[id] = applyReview(undefined, v.r, v.t);
        deck.log.push([v.t, id, CODE[v.r]]);
      });
    return true;
  }

  /** novo | revisar | dominado | aprendendo */
  function cardStatus(state, todayIso) {
    if (!state) return 'novo';
    if (state.d <= todayIso) return 'revisar';
    if (state.l >= MASTERED) return 'dominado';
    return 'aprendendo';
  }

  /* ---------- Estatísticas de um conjunto de cartões ---------- */
  /**
   * items: [{ deckId, deck, assuntoId, assuntoNome, section, card }]
   * Devolve tudo o que o dashboard mostra.
   */
  function computeStats(items, { rangeDays = 30, forecastDays = 14 } = {}) {
    const t0 = today();
    const counts = { novo: 0, aprendendo: 0, revisar: 0, dominado: 0 };
    const forecast = new Array(forecastDays).fill(0);
    const byAssunto = new Map();
    const keys = new Set();
    let overdue = 0;
    let nextDue = null;

    for (const it of items) {
      const s = it.deck.srs && it.deck.srs[it.card.id];
      it.state = s;
      it.status = cardStatus(s, t0);
      counts[it.status]++;
      keys.add(it.deckId + '|' + it.card.id);

      if (!byAssunto.has(it.assuntoId)) {
        byAssunto.set(it.assuntoId, {
          id: it.assuntoId, nome: it.assuntoNome, total: 0, last: 0,
          counts: { novo: 0, aprendendo: 0, revisar: 0, dominado: 0 },
        });
      }
      const a = byAssunto.get(it.assuntoId);
      a.total++;
      a.counts[it.status]++;

      if (s) {
        if (s.d < t0) overdue++;
        const idx = Math.max(0, daysBetween(t0, s.d));
        if (idx < forecastDays) forecast[idx]++;
        if (s.d > t0 && (!nextDue || s.d < nextDue)) nextDue = s.d;
        if (s.t > a.last) a.last = s.t;
      }
    }
    const nextDueCount = nextDue ? items.filter((it) => it.state && it.state.d === nextDue).length : 0;

    // Histórico de avaliações (só dos cartões que ainda existem)
    const events = [];
    const seenDecks = new Set();
    for (const it of items) {
      if (seenDecks.has(it.deckId)) continue;
      seenDecks.add(it.deckId);
      for (const [t, cardId, code] of it.deck.log || []) {
        const key = it.deckId + '|' + cardId;
        if (keys.has(key)) events.push({ t, key, r: NAME[code], day: dateOf(t) });
      }
    }
    events.sort((a, b) => a.t - b.t);

    // Revisões por dia no período
    const start = addDays(t0, -(rangeDays - 1));
    const daily = [];
    const dayIndex = new Map();
    for (let i = 0; i < rangeDays; i++) {
      const day = addDays(start, i);
      dayIndex.set(day, i);
      daily.push({ day, facil: 0, medio: 0, dificil: 0 });
    }
    const studyDays = new Set();
    const reviewedTodayKeys = new Set();
    let reviewsToday = 0;
    const win = (from, to) => ({ ok: 0, total: 0, from, to });
    const last7 = win(addDays(t0, -6), t0);
    const prev7 = win(addDays(t0, -13), addDays(t0, -7));
    for (const ev of events) {
      studyDays.add(ev.day);
      if (dayIndex.has(ev.day)) daily[dayIndex.get(ev.day)][ev.r]++;
      if (ev.day === t0) { reviewsToday++; reviewedTodayKeys.add(ev.key); }
      for (const w of [last7, prev7]) {
        if (ev.day >= w.from && ev.day <= w.to) { w.total++; if (ev.r !== 'dificil') w.ok++; }
      }
    }
    const pct = (w) => (w.total ? Math.round((w.ok / w.total) * 100) : null);

    // Dias seguidos estudando (se hoje ainda não estudou, conta até ontem)
    let streak = 0;
    let cursor = studyDays.has(t0) ? t0 : addDays(t0, -1);
    while (studyDays.has(cursor)) { streak++; cursor = addDays(cursor, -1); }

    // Evolução: refaz a agenda dia a dia para saber quantos estavam estudados e dominados em cada data
    const levels = new Map();
    let mastered = 0;
    let p = 0;
    const evolution = [];
    for (const d of daily) {
      while (p < events.length && events[p].day <= d.day) {
        const ev = events[p++];
        const old = levels.has(ev.key) ? levels.get(ev.key) : null;
        const now = nextLevel(old, ev.r);
        if (old != null && old >= MASTERED) mastered--;
        if (now >= MASTERED) mastered++;
        levels.set(ev.key, now);
      }
      evolution.push({ day: d.day, estudados: levels.size, dominados: mastered });
    }

    // Pontos de atenção: cartões com mais erros
    const attention = items
      .filter((it) => it.state && it.state.e > 0)
      .sort((a, b) =>
        b.state.e - a.state.e ||
        (b.state.r === 'dificil') - (a.state.r === 'dificil') ||
        b.state.t - a.state.t)
      .slice(0, 5);

    return {
      today: t0,
      total: items.length,
      counts,
      overdue,
      nextDue,
      nextDueCount,
      forecast: forecast.map((value, i) => ({ day: addDays(t0, i), value })),
      reviewedToday: reviewedTodayKeys.size,
      reviewsToday,
      accuracy7: pct(last7),
      accuracyPrev7: pct(prev7),
      reviews7: last7.total,
      streak,
      daily,
      evolution,
      assuntos: [...byAssunto.values()],
      attention,
      studiedEver: studyDays.size > 0,
    };
  }

  root.FlashSRS = {
    INTERVALS, MASTERED,
    today, dateOf, addDays, daysBetween,
    recordReview, migrateDeck, cardStatus, computeStats,
  };
})(typeof window !== 'undefined' ? window : globalThis);
