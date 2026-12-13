/*
 * Servidor do app (Railway ou uso local), com login.
 *
 *   npm start                       usa as variáveis de ambiente do sistema (Railway)
 *   npm run dev                     lê as variáveis do arquivo .env (uso local)
 *
 * No computador, o terminal mostra também o endereço para abrir no celular/tablet pela mesma rede Wi-Fi.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handle, parseUsers } from './auth.js';
import { redisStore } from './storage.js';
import { fileStore } from './file-store.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || process.argv[2] || 8080);
// Dados dos usuários (sincronização entre aparelhos): Redis se configurado, senão arquivos em DATA_DIR
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const store = redisStore(process.env) || fileStore(DATA_DIR);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
// Só estes arquivos são públicos para o navegador (server.js, auth.js, .env etc. nunca são entregues)
const STATIC = /^\/(index\.html|styles\.css|app\.js|parser\.js|srs\.js|charts\.js|sync\.js|sw\.js|manifest\.webmanifest|(lib|icons)\/[\w.-]+)?$/;

/** Converte o pedido do Node para um Request padrão da web (o mesmo formato usado no Vercel). */
function toWebRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const url = `${proto}://${req.headers.host || 'localhost'}${req.url}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v != null) headers.set(k, v);
  }
  const init = { method: req.method, headers };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return new Request(url, init);
}

async function sendWebResponse(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!STATIC.test(urlPath) || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Não encontrado');
  }
  const file = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado');
  }
}

http.createServer(async (req, res) => {
  try {
    const authResponse = await handle(toWebRequest(req), process.env, { store });
    if (authResponse) return await sendWebResponse(res, authResponse);
    await serveStatic(req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Erro interno');
  }
}).listen(PORT, '0.0.0.0', () => {
  const users = parseUsers(process.env);
  console.log(`Flashcards rodando na porta ${PORT}`);
  console.log(`  Neste computador: http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  Na rede (celular/tablet): http://${a.address}:${PORT}`);
    }
  }
  if (!users.size) console.warn('ATENÇÃO: nenhum usuário configurado (APP_USER/APP_PASSWORD ou APP_USERS). O app vai mostrar "Configuração pendente".');
  else console.log(`  Usuários: ${[...users.values()].map((u) => u.name).join(', ')}`);
  console.log(redisStore(process.env) ? '  Dados sincronizados no Redis (Upstash)' : `  Dados sincronizados em ${DATA_DIR}`);
  if (!process.env.SESSION_SECRET) console.warn('ATENÇÃO: defina SESSION_SECRET (texto longo e aleatório) para assinar as sessões.');
});
