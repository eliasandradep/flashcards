/*
 * Agenda de revisão espaçada (as mesmas regras do Anki) e estatísticas de estudo.
 *
 * Algoritmo SM-2 do Anki (agendador v3, sem FSRS), com as opções padrão de um baralho novo:
 *   Etapas de aprendizado 1 min e 10 min · intervalo de graduação 1 dia · intervalo "Fácil" 4 dias
 *   Etapa de reaprendizado 10 min · novo intervalo após erro 0% (mínimo 1 dia)
 *   Facilidade inicial 250% · bônus "Fácil" 130% · intervalo "Difícil" 120% · modificador 100%
 *   Facilidade mínima 130% · intervalo máximo 36500 dias · 20 cartões novos por dia
 *   Sanguessuga (leech) com 8 erros · antecipar aprendizado em até 20 min · intervalos com "fuzz"
 *
 * Botões (como no Anki): De novo, Difícil, Bom, Fácil.
 *   Cartão novo / em aprendizado: De novo → volta à 1ª etapa (1 min); Difícil → repete a etapa
 *     (na 1ª, média das duas: 6 min); Bom → próxima etapa (10 min) e, depois da última, 1 dia;
 *     Fácil → sai do aprendizado com 4 dias.
 *   Cartão em revisão (intervalo I, facilidade F, A dias de atraso):
 *     De novo → F − 20%, conta um erro (lapso) e vai para o reaprendizado (10 min); depois volta com 1 dia
 *     Difícil → I × 1,2 (pelo menos I + 1) e F − 15%
 *     Bom     → (I + A/2) × F (pelo menos o de Difícil + 1)
 *     Fácil   → (I + A) × F × 1,3 (pelo menos o de Bom + 1) e F + 15%
 *   Revisado antes da data, usa as regras de revisão antecipada do Anki.
 * O cartão é "maduro" (dominado) quando o intervalo chega a 21 dias, como nas estatísticas do Anki.
 *
 * Por baralho (deck) ficam guardados:
 *   deck.srs[cardId] = {
 *     q: 'learn' | 'review' | 'relearn',  i: etapa atual (aprendizado),  due: quando volta (ms, aprendizado),
 *     d: 'AAAA-MM-DD' (dia em que volta),  ivl: intervalo em dias,  f: facilidade (2.5 = 250%),
 *     n: revisões,  e: erros (lapsos),  t: última vez,  r: último botão }
 *   deck.log = [[timestamp, cardId, código], ...]  — histórico para os gráficos
 *     códigos: 1 Bom, 2 Difícil, 3 De novo, 4 Fácil  (1–3 também valem para o histórico antigo:
 *     Fácil → Bom, Médio → Difícil, Difícil → De novo)
 */
(function (root) {
  'use strict';

  const CONF = {
    learnSteps: [1, 10],      // minutos
    relearnSteps: [10],       // minutos
    graduatingIvl: 1,         // dias
    easyIvl: 4,               // dias
    startEase: 2.5,
    minEase: 1.3,
    easyBonus: 1.3,
    hardMult: 1.2,
    ivlMod: 1,
    lapseMult: 0,
    minIvl: 1,
    maxIvl: 36500,
    newPerDay: 20,
    learnAheadMin: 20,
    leech: 8,
    mature: 21,
  };
  const MIN = 60 * 1000;
  const RATINGS = ['again', 'hard', 'good', 'easy'];
  const CODE = { good: 1, hard: 2, again: 3, easy: 4 };
  const NAME = { 1: 'good', 2: 'hard', 3: 'again', 4: 'easy' };
  // Avaliações da versão anterior do app (3 botões)
  const OLD = { facil: 'good', medio: 'hard', dificil: 'again' };
  const OLD_INTERVALS = [1, 3, 7, 15, 30, 60];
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

  const normRating = (r) => OLD[r] || (CODE[r] ? r : null);

  /** Converte a agenda antiga (níveis 1, 3, 7, 15, 30, 60 dias) para o formato do Anki. */
  function normState(s) {
    if (!s || s.q) return s;
    const e = s.e || 0;
    return {
      q: 'review',
      i: 0,
      d: s.d,
      ivl: OLD_INTERVALS[s.l] || 1,
      f: Math.max(CONF.minEase, CONF.startEase - 0.2 * e),
      n: s.n || 0,
      e,
      t: s.t || 0,
      r: normRating(s.r),
    };
  }

  /* ---------- Agendador ---------- */
  // "Fuzz" do Anki: espalha um pouco os intervalos para os cartões não vencerem todos no mesmo dia
  const FUZZ = [{ start: 2.5, end: 7, f: 0.15 }, { start: 7, end: 20, f: 0.1 }, { start: 20, end: Infinity, f: 0.05 }];
  function fuzzRange(ivl, minimum) {
    if (ivl < 2.5) return [ivl, ivl];
    let delta = 1;
    for (const r of FUZZ) delta += r.f * Math.max(0, Math.min(ivl, r.end) - r.start);
    let lo = Math.round(ivl - delta), hi = Math.round(ivl + delta);
    lo = Math.max(lo, minimum, 1);
    hi = Math.min(Math.max(hi, lo), CONF.maxIvl);
    return [lo, hi];
  }
  function constrain(ivl, minimum, fuzz) {
    let v = Math.round(ivl * CONF.ivlMod);
    v = Math.min(Math.max(v, minimum, CONF.minIvl), CONF.maxIvl);
    if (fuzz) {
      const [lo, hi] = fuzzRange(v, minimum);
      v = lo + Math.floor(Math.random() * (hi - lo + 1));
    }
    return v;
  }

  // Etapa "Difícil": na primeira etapa, a média entre a 1ª e a 2ª (ou 1,5× se só houver uma)
  function hardDelay(steps, i) {
    if (i === 0) return steps.length > 1 ? (steps[0] + steps[1]) / 2 : Math.min(steps[0] * 1.5, steps[0] + 1440);
    return steps[i];
  }

  const learning = (base, i, mins, now) => {
    const due = now + Math.round(mins) * MIN;
    return { ...base, i, due, d: dateOf(due) };
  };
  const toReview = (base, ivl, now) => {
    const s = { ...base, q: 'review', i: 0, ivl, d: addDays(dateOf(now), ivl) };
    delete s.due;
    return s;
  };

  /** Os intervalos de Difícil, Bom e Fácil para um cartão em revisão (como o Anki calcula). */
  function reviewIntervals(s, now, fuzz) {
    const scheduled = s.ivl || 1;
    const t0 = dateOf(now);
    const late = daysBetween(s.d, t0); // > 0: atrasado; < 0: adiantado
    const f = s.f || CONF.startEase;
    if (late >= 0) {
      const hardMin = CONF.hardMult <= 1 ? 0 : scheduled + 1;
      const hard = constrain(scheduled * CONF.hardMult, hardMin, fuzz);
      const goodMin = CONF.hardMult <= 1 ? scheduled + 1 : hard + 1;
      const good = constrain((scheduled + late / 2) * f, goodMin, fuzz);
      const easy = constrain((scheduled + late) * f * CONF.easyBonus, good + 1, fuzz);
      return { hard, good, easy };
    }
    // Revisão antecipada (antes do dia marcado)
    const elapsed = Math.max(0, s.t ? daysBetween(dateOf(s.t), t0) : scheduled + late);
    const hard = constrain(Math.max(elapsed * CONF.hardMult, scheduled * (CONF.hardMult / 2)), 1, fuzz);
    const good = constrain(Math.max(elapsed * f, scheduled), 1, fuzz);
    const reduced = CONF.easyBonus - (CONF.easyBonus - 1) / 2;
    const easy = constrain(Math.max(elapsed * f, scheduled) * reduced, 1, fuzz);
    return { hard, good: Math.max(good, hard), easy: Math.max(easy, good) };
  }

  /**
   * Próximo estado de um cartão depois de responder r ('again' | 'hard' | 'good' | 'easy').
   * fuzz: false deixa o resultado previsível (gráficos e prévia dos botões).
   */
  function applyReview(prev, r, now = Date.now(), { fuzz = true } = {}) {
    const s = normState(prev);
    const base = {
      ...(s || { q: 'learn', i: 0, ivl: 0, f: CONF.startEase, e: 0 }),
      n: ((s && s.n) || 0) + 1,
      t: now,
      r,
    };
    if (!s || s.q === 'learn' || s.q === 'relearn') {
      const relearn = !!s && s.q === 'relearn';
      const steps = relearn ? CONF.relearnSteps : CONF.learnSteps;
      const i = s ? Math.min(s.i || 0, steps.length - 1) : 0;
      const q = relearn ? 'relearn' : 'learn';
      if (r === 'again') return learning({ ...base, q }, 0, steps[0], now);
      if (r === 'hard') return learning({ ...base, q }, i, hardDelay(steps, i), now);
      if (r === 'good') {
        if (i + 1 < steps.length) return learning({ ...base, q }, i + 1, steps[i + 1], now);
        return toReview(base, relearn ? Math.max(base.ivl || 1, CONF.minIvl) : CONF.graduatingIvl, now);
      }
      // Fácil: sai do aprendizado na hora
      return toReview(base, relearn ? Math.max(base.ivl || 1, CONF.minIvl) + 1 : constrain(CONF.easyIvl, 1, fuzz), now);
    }
    // Revisão
    if (r === 'again') {
      const f = Math.max(CONF.minEase, (s.f || CONF.startEase) - 0.2);
      const ivl = Math.max(CONF.minIvl, Math.round((s.ivl || 1) * CONF.lapseMult));
      const lapsed = { ...base, f, e: (s.e || 0) + 1, ivl };
      if (!CONF.relearnSteps.length) return toReview(lapsed, ivl, now);
      return learning({ ...lapsed, q: 'relearn' }, 0, CONF.relearnSteps[0], now);
    }
    const ivls = reviewIntervals(s, now, fuzz);
    const f = s.f || CONF.startEase;
    if (r === 'hard') return toReview({ ...base, f: Math.max(CONF.minEase, f - 0.15) }, ivls.hard, now);
    if (r === 'good') return toReview(base, ivls.good, now);
    return toReview({ ...base, f: f + 0.15 }, ivls.easy, now);
  }

  /** Texto do tempo até a próxima revisão, como aparece em cima de cada botão do Anki. */
  function fmtWait(state, now) {
    if (state.q !== 'review') {
      const m = Math.max(1, Math.round((state.due - now) / MIN));
      return m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
    }
    const d = state.ivl;
    if (d < 30) return `${d} ${d === 1 ? 'dia' : 'dias'}`;
    if (d < 365) { const m = Math.round((d / 30) * 10) / 10; return `${String(m).replace('.', ',')} ${m < 2 ? 'mês' : 'meses'}`; }
    const y = Math.round((d / 365) * 10) / 10;
    return `${String(y).replace('.', ',')} ${y < 2 ? 'ano' : 'anos'}`;
  }

  /** Prévia dos quatro botões: { again: '1 min', hard: '6 min', good: '10 min', easy: '4 dias' }. */
  function preview(state, now = Date.now()) {
    const out = {};
    for (const r of RATINGS) out[r] = fmtWait(applyReview(state, r, now, { fuzz: false }), now);
    return out;
  }

  /** Registra uma resposta: atualiza a agenda do cartão e o histórico. Devolve o novo estado. */
  function recordReview(deck, cardId, r, t = Date.now()) {
    r = normRating(r);
    if (!r) return null;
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
    return deck.srs[cardId];
  }

  /**
   * Atualiza dados antigos: monta a agenda de quem só tinha a última avaliação e converte
   * a agenda e as avaliações de 3 botões para o formato do Anki. Devolve true se mudou algo.
   */
  function migrateDeck(deck) {
    let changed = false;
    if (!deck.srs || !deck.log) {
      deck.srs = {};
      deck.log = [];
      Object.entries(deck.ratings || {})
        .filter(([, v]) => v && normRating(v.r))
        .sort((a, b) => a[1].t - b[1].t)
        .forEach(([id, v]) => {
          deck.srs[id] = applyReview(deck.srs[id], normRating(v.r), v.t, { fuzz: false });
          deck.log.push([v.t, id, CODE[normRating(v.r)]]);
        });
      changed = true;
    }
    for (const [id, s] of Object.entries(deck.srs)) {
      if (s && !s.q) { deck.srs[id] = normState(s); changed = true; }
    }
    for (const v of Object.values(deck.ratings || {})) {
      if (v && OLD[v.r]) { v.r = OLD[v.r]; changed = true; }
    }
    return changed;
  }

  /* ---------- Situação dos cartões ---------- */
  const inLearning = (s) => !!s && (s.q === 'learn' || s.q === 'relearn');

  /** Vence hoje (ou já venceu). Cartões em aprendizado que voltam ainda hoje contam. */
  const isDueToday = (state, todayIso = today()) => { const s = normState(state); return !!s && s.d <= todayIso; };

  /** Já pode ser mostrado agora (aprendizado: na hora marcada, com até 20 min de antecedência). */
  function isDueNow(state, now = Date.now()) {
    const s = normState(state);
    if (!s) return false;
    if (inLearning(s)) return s.due <= now + CONF.learnAheadMin * MIN;
    return s.d <= dateOf(now);
  }

  /** novo | revisar | dominado | aprendendo */
  function cardStatus(state, todayIso) {
    const s = normState(state);
    if (!s) return 'novo';
    if (s.d <= todayIso) return 'revisar';
    if (s.q === 'review' && s.ivl >= CONF.mature) return 'dominado';
    return 'aprendendo';
  }

  const isLeech = (state) => { const s = normState(state); return !!s && (s.e || 0) >= CONF.leech; };

  /** Cartões vistos pela primeira vez hoje neste baralho (para o limite de novos por dia). */
  function newStudiedToday(deck, todayIso = today()) {
    const before = new Set();
    const todays = new Set();
    for (const [t, id] of deck.log || []) {
      const day = dateOf(t);
      if (day < todayIso) before.add(id);
      else if (day === todayIso) todays.add(id);
    }
    let n = 0;
    for (const id of todays) if (!before.has(id)) n++;
    return n;
  }
  const newLeftToday = (deck) => Math.max(0, CONF.newPerDay - newStudiedToday(deck));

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
      const s = normState(it.deck.srs && it.deck.srs[it.card.id]);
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

    // Histórico de respostas (só dos cartões que ainda existem)
    const events = [];
    const seenDecks = new Set();
    for (const it of items) {
      if (seenDecks.has(it.deckId)) continue;
      seenDecks.add(it.deckId);
      for (const [t, cardId, code] of it.deck.log || []) {
        const key = it.deckId + '|' + cardId;
        if (keys.has(key) && NAME[code]) events.push({ t, key, r: NAME[code], day: dateOf(t) });
      }
    }
    events.sort((a, b) => a.t - b.t);

    // Respostas por dia no período
    const start = addDays(t0, -(rangeDays - 1));
    const daily = [];
    const dayIndex = new Map();
    for (let i = 0; i < rangeDays; i++) {
      const day = addDays(start, i);
      dayIndex.set(day, i);
      daily.push({ day, again: 0, hard: 0, good: 0, easy: 0 });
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
        if (ev.day >= w.from && ev.day <= w.to) { w.total++; if (ev.r !== 'again') w.ok++; }
      }
    }
    const pct = (w) => (w.total ? Math.round((w.ok / w.total) * 100) : null);

    // Dias seguidos estudando (se hoje ainda não estudou, conta até ontem)
    let streak = 0;
    let cursor = studyDays.has(t0) ? t0 : addDays(t0, -1);
    while (studyDays.has(cursor)) { streak++; cursor = addDays(cursor, -1); }

    // Evolução: refaz a agenda resposta a resposta para saber quantos estavam estudados e maduros
    // em cada dia (as respostas de antes do período entram no ponto de partida)
    const states = new Map();
    let mastered = 0;
    let p = 0;
    const isMature = (s) => !!s && s.q === 'review' && s.ivl >= CONF.mature;
    const evolution = [];
    for (const d of daily) {
      while (p < events.length && events[p].day <= d.day) {
        const ev = events[p++];
        const old = states.get(ev.key);
        const now = applyReview(old, ev.r, ev.t, { fuzz: false });
        if (isMature(old)) mastered--;
        if (isMature(now)) mastered++;
        states.set(ev.key, now);
      }
      evolution.push({ day: d.day, estudados: states.size, dominados: mastered });
    }

    // Pontos de atenção: cartões com mais erros (lapsos); 8 ou mais são "sanguessugas" no Anki
    const attention = items
      .filter((it) => it.state && it.state.e > 0)
      .sort((a, b) =>
        b.state.e - a.state.e ||
        (b.state.r === 'again') - (a.state.r === 'again') ||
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

  const api = {
    CONF, RATINGS,
    today, dateOf, addDays, daysBetween,
    normRating, normState, applyReview, preview, fmtWait,
    recordReview, migrateDeck, cardStatus, isDueToday, isDueNow, inLearning, isLeech,
    newStudiedToday, newLeftToday, computeStats,
  };
  root.FlashSRS = api;
})(typeof window !== 'undefined' ? window : globalThis);
