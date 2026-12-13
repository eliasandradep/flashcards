/*
 * Dados de cada usuário guardados no servidor, para sincronizar entre aparelhos.
 *
 * Usa só APIs padrão da web (fetch, Request, Response): roda no middleware do Vercel e no Node.
 *
 * Onde os dados ficam:
 *   - Vercel: banco Redis da Upstash (integração do Vercel Marketplace). O Vercel cria sozinho as
 *     variáveis KV_REST_API_URL e KV_REST_API_TOKEN (ou UPSTASH_REDIS_REST_URL / _TOKEN).
 *   - Servidor Node (local/Railway): arquivo em disco (ver file-store.js), se não houver Redis.
 *
 * Cada gravação informa a versão (rev) em que se baseou. Se outro aparelho gravou antes,
 * a gravação é recusada (409) e o app junta as duas versões antes de tentar de novo.
 */

const MAX_BYTES = 4 * 1024 * 1024; // limite de um pedido no Vercel (~4,5 MB)

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

// Grava só se ninguém gravou desde a versão informada (tudo numa operação só, no próprio Redis)
const CAS_SCRIPT = `local r = tonumber(redis.call('GET', KEYS[1]) or '0')
if r ~= tonumber(ARGV[1]) then return {0, r} end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[1], r + 1)
return {1, r + 1}`;

/** Banco Redis da Upstash pela API REST (sem bibliotecas). null se não estiver configurado. */
export function redisStore(env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (!url || !token) return null;

  async function command(args) {
    const res = await fetch(url.replace(/\/+$/, ''), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new Error('Redis: ' + (body.error || res.status));
    return body.result;
  }
  const keys = (user) => [`fc:${user}:rev`, `fc:${user}:data`];

  return {
    async get(user) {
      const [rev, data] = await command(['MGET', ...keys(user)]);
      return { rev: Number(rev || 0), data: data ?? null };
    },
    async put(user, baseRev, text) {
      const [ok, rev] = await command(['EVAL', CAS_SCRIPT, '2', ...keys(user), String(baseRev), text]);
      return { ok: Number(ok) === 1, rev: Number(rev) };
    },
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/** Resposta com os dados guardados (o texto salvo vai direto, sem converter de novo). */
const dataResponse = ({ rev, data }, status = 200) =>
  new Response(`{"rev":${rev},"data":${data ?? 'null'}}`, { status, headers: JSON_HEADERS });

/**
 * GET  /api/data  → { rev, data }
 * PUT  /api/data  { baseRev, data } → { rev }  ou 409 { rev, data } se outro aparelho gravou antes
 */
export async function handleData(request, user, store) {
  if (!store) return json({ error: 'not-configured' }, 503);
  try {
    if (request.method === 'GET') return dataResponse(await store.get(user));

    if (request.method === 'PUT') {
      const text = await request.text();
      if (text.length > MAX_BYTES) return json({ error: 'too-large' }, 413);
      let body;
      try { body = JSON.parse(text); } catch { return json({ error: 'invalid' }, 400); }
      const data = body && body.data;
      const baseRev = Number(body && body.baseRev);
      if (!Number.isInteger(baseRev) || baseRev < 0 || !data || typeof data !== 'object' ||
        !Array.isArray(data.concursos) || typeof data.decks !== 'object') {
        return json({ error: 'invalid' }, 400);
      }
      const result = await store.put(user, baseRev, JSON.stringify(data));
      if (!result.ok) return dataResponse(await store.get(user), 409);
      return json({ rev: result.rev });
    }

    return json({ error: 'method' }, 405);
  } catch (err) {
    console.error(err);
    return json({ error: 'storage' }, 502);
  }
}
