/*
 * Login do app (usuário e senha), feito no servidor.
 *
 * Usa só APIs padrão da web (Request, Response, crypto.subtle), então o mesmo
 * código roda no Node (server.js → Railway/local) e no middleware do Vercel.
 *
 * Variáveis de ambiente:
 *   APP_USER + APP_PASSWORD   um único usuário
 *   APP_USERS                 vários usuários: "ana:senha1,bruno:senha2"
 *   SESSION_SECRET            texto longo e aleatório que assina o cookie de sessão
 *
 * handle(request, env, { store }) devolve uma Response (login, redirecionamento, 401, /api/data…)
 * ou null quando o pedido está autorizado e o arquivo do app pode ser entregue.
 * store: onde guardar os dados do usuário (ver storage.js); sem ele, usa o Redis se configurado.
 */
import { handleData, redisStore } from './storage.js';

const SESSION_COOKIE = 'fc_session';
const USER_COOKIE = 'fc_user';          // só o nome, legível pelo app (para mostrar quem está logado)
const MAX_AGE = 60 * 60 * 24 * 30;      // 30 dias
const PUBLIC_PATHS = [/^\/icons\/[\w.-]+$/, /^\/manifest\.webmanifest$/, /^\/favicon\.ico$/];
const MAX_FAILS = 8;                    // tentativas erradas por IP…
const FAIL_WINDOW = 15 * 60 * 1000;     // …a cada 15 minutos

const enc = new TextEncoder();
const dec = new TextDecoder();
const failures = new Map();             // ip → { count, first }

/* ---------- Configuração ---------- */
export function parseUsers(env) {
  const users = new Map();
  const add = (name, password) => {
    name = String(name || '').trim();
    if (name && password) users.set(name.toLowerCase(), { name, password: String(password) });
  };
  for (const part of String(env.APP_USERS || '').split(/[,\n]/)) {
    const i = part.indexOf(':');
    if (i > 0) add(part.slice(0, i), part.slice(i + 1).trim());
  }
  if (env.APP_USER && env.APP_PASSWORD) add(env.APP_USER, env.APP_PASSWORD);
  return users;
}

function getConfig(env) {
  const users = parseUsers(env);
  // Sem SESSION_SECRET, deriva um segredo das próprias credenciais (funciona, mas é menos robusto)
  const secret = env.SESSION_SECRET || 'derivado|' + [...users.values()].map((u) => u.name + ':' + u.password).join('|');
  return { users, secret, hasSecret: !!env.SESSION_SECRET };
}

/* ---------- Criptografia ---------- */
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Compara senhas em tempo constante (compara os HMACs, não o texto). */
async function passwordMatches(cfg, given, expected) {
  return sameBytes(await hmac(cfg.secret, 'senha|' + given), await hmac(cfg.secret, 'senha|' + expected));
}

/** Token = dados.assinatura. A senha do usuário entra na assinatura: trocar a senha encerra as sessões. */
async function createToken(cfg, user) {
  const payload = b64url(enc.encode(JSON.stringify({ u: user.name.toLowerCase(), e: Math.floor(Date.now() / 1000) + MAX_AGE })));
  const sig = b64url(await hmac(cfg.secret, payload + '|' + user.password));
  return payload + '.' + sig;
}

async function readToken(cfg, token) {
  try {
    const [payload, sig] = String(token || '').split('.');
    if (!payload || !sig) return null;
    const data = JSON.parse(dec.decode(fromB64url(payload)));
    if (!data.e || data.e < Date.now() / 1000) return null;
    const user = cfg.users.get(data.u);
    if (!user) return null;
    const expected = await hmac(cfg.secret, payload + '|' + user.password);
    return sameBytes(fromB64url(sig), expected) ? user : null;
  } catch {
    return null;
  }
}

/* ---------- HTTP ---------- */
function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function cookie(name, value, { secure, httpOnly, maxAge }) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; SameSite=Lax` +
    (httpOnly ? '; HttpOnly' : '') + (secure ? '; Secure' : '');
}

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
};

function htmlResponse(body, status = 200) {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS } });
}

function redirect(location, cookies = []) {
  const headers = new Headers({ location, ...SECURITY_HEADERS });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 303, headers });
}

/** Só aceita voltar para caminhos do próprio site (evita redirecionamento para fora). */
function safeNext(value) {
  const v = String(value || '');
  return v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') && !v.startsWith('/login') ? v : '/';
}

function clientIp(request) {
  return (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    request.headers.get('x-real-ip') || 'local';
}

function isLockedOut(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > FAIL_WINDOW) { failures.delete(ip); return false; }
  return f.count >= MAX_FAILS;
}

function registerFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() - f.first > FAIL_WINDOW) failures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
  if (failures.size > 5000) failures.clear(); // evita crescer sem limite
}

export async function currentUser(request, env) {
  return readToken(getConfig(env), getCookie(request, SESSION_COOKIE));
}

export async function handle(request, env, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const secure = url.protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';

  if (PUBLIC_PATHS.some((re) => re.test(path))) return null;

  const cfg = getConfig(env);
  if (!cfg.users.size) return htmlResponse(setupPage(), 503);

  if (path === '/login') {
    if (request.method === 'POST') return login(request, cfg, secure);
    if (await readToken(cfg, getCookie(request, SESSION_COOKIE))) return redirect(safeNext(url.searchParams.get('next')));
    return htmlResponse(loginPage({ next: safeNext(url.searchParams.get('next')) }));
  }

  if (path === '/logout') {
    return redirect('/login', [
      cookie(SESSION_COOKIE, '', { secure, httpOnly: true, maxAge: 0 }),
      cookie(USER_COOKIE, '', { secure, maxAge: 0 }),
    ]);
  }

  const user = await readToken(cfg, getCookie(request, SESSION_COOKIE));

  if (path === '/api/me') {
    return new Response(JSON.stringify(user ? { user: user.name } : { error: 'não autenticado' }), {
      status: user ? 200 : 401,
      headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS },
    });
  }

  if (path === '/api/data') {
    if (!user) {
      return new Response(JSON.stringify({ error: 'não autenticado' }), {
        status: 401, headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS },
      });
    }
    const store = opts.store !== undefined ? opts.store : redisStore(env);
    return handleData(request, user.name.toLowerCase(), store);
  }

  if (user) return null; // autorizado: entrega o arquivo normalmente

  const wantsPage = request.method === 'GET' && (request.headers.get('accept') || '').includes('text/html');
  if (wantsPage) {
    const next = path === '/' || path === '/index.html' ? '' : '?next=' + encodeURIComponent(path + url.search);
    return redirect('/login' + next);
  }
  return new Response('Não autenticado', { status: 401, headers: SECURITY_HEADERS });
}

async function login(request, cfg, secure) {
  const ip = clientIp(request);
  let form;
  try { form = await request.formData(); } catch { form = new FormData(); }
  const name = String(form.get('usuario') || '').trim();
  const password = String(form.get('senha') || '');
  const next = safeNext(form.get('next'));

  if (isLockedOut(ip)) {
    return htmlResponse(loginPage({ usuario: name, next, error: 'Muitas tentativas erradas. Aguarde 15 minutos e tente de novo.' }), 429);
  }

  const user = cfg.users.get(name.toLowerCase());
  // Faz a comparação mesmo se o usuário não existir, para não revelar quais usuários existem
  const ok = await passwordMatches(cfg, password, user ? user.password : '\u0000inexistente') && !!user;
  if (!ok) {
    registerFailure(ip);
    await new Promise((r) => setTimeout(r, 600));
    return htmlResponse(loginPage({ usuario: name, next, error: 'Usuário ou senha incorretos.' }), 401);
  }

  failures.delete(ip);
  const token = await createToken(cfg, user);
  return redirect(next, [
    cookie(SESSION_COOKIE, token, { secure, httpOnly: true, maxAge: MAX_AGE }),
    cookie(USER_COOKIE, user.name, { secure, maxAge: MAX_AGE }),
  ]);
}

/* ---------- Páginas ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#17365d">
<meta name="robots" content="noindex">
<title>${esc(title)} · Flashcards</title>
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; display: flex; align-items: center; justify-content: center;
    padding: max(24px, env(safe-area-inset-top)) 18px max(24px, env(safe-area-inset-bottom));
    background: linear-gradient(160deg, #17365d 0%, #24507f 55%, #f6f8fb 55.1%);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, Arial, sans-serif;
    color: #1f2933; -webkit-text-size-adjust: 100%;
  }
  .card {
    width: 100%; max-width: 380px; background: #fff; border-radius: 16px;
    box-shadow: 0 20px 50px rgba(15, 30, 50, .22); padding: 32px 28px 28px;
  }
  .logo { display: flex; align-items: center; gap: 12px; margin-bottom: 26px; }
  .logo img { width: 48px; height: 48px; border-radius: 12px; }
  .logo b { display: block; font-size: 20px; color: #17365d; }
  .logo span { font-size: 13px; color: #5f6b7a; }
  h1 { font-size: 22px; color: #17365d; margin: 0 0 18px; }
  label { display: block; font-size: 14px; font-weight: 600; color: #17365d; margin: 14px 0 6px; }
  .field { position: relative; }
  input[type=text], input[type=password] {
    width: 100%; font: inherit; font-size: 16px; padding: 12px 14px; border: 1px solid #dbe3ec;
    border-radius: 10px; outline: none; background: #fff; color: inherit;
  }
  input:focus { border-color: #24507f; box-shadow: 0 0 0 3px rgba(36, 80, 127, .15); }
  .field input { padding-right: 70px; }
  .show {
    position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
    border: 0; background: none; color: #24507f; font: inherit; font-size: 13px; font-weight: 600;
    padding: 8px; cursor: pointer;
  }
  .error {
    background: #fdecec; color: #a12626; border-radius: 10px; padding: 10px 12px;
    font-size: 14px; margin-bottom: 6px;
  }
  button[type=submit] {
    width: 100%; margin-top: 24px; min-height: 48px; border: 0; border-radius: 10px;
    background: #17365d; color: #fff; font: inherit; font-size: 16px; font-weight: 700; cursor: pointer;
  }
  button[type=submit]:hover { background: #24507f; }
  p.small { font-size: 13px; color: #5f6b7a; line-height: 1.5; margin: 18px 0 0; }
  code { background: #eef3f8; padding: 1px 5px; border-radius: 4px; font-size: 13px; }
</style>
</head>
<body>
<main class="card">
  <div class="logo">
    <img src="/icons/icon-192.png" alt="">
    <div><b>Flashcards</b><span>para concursos</span></div>
  </div>
  ${body}
</main>
</body>
</html>`;
}

function loginPage({ usuario = '', error = '', next = '/' } = {}) {
  return shell('Entrar', `
  <h1>Entrar</h1>
  ${error ? `<div class="error" role="alert">${esc(error)}</div>` : ''}
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${esc(next)}">
    <label for="usuario">Usuário</label>
    <input type="text" id="usuario" name="usuario" value="${esc(usuario)}" autocomplete="username"
      autocapitalize="none" autocorrect="off" spellcheck="false" required ${usuario ? '' : 'autofocus'}>
    <label for="senha">Senha</label>
    <div class="field">
      <input type="password" id="senha" name="senha" autocomplete="current-password" required ${usuario ? 'autofocus' : ''}>
      <button type="button" class="show" id="show" aria-label="Mostrar senha">Mostrar</button>
    </div>
    <button type="submit">Entrar</button>
  </form>
  <script>
    document.getElementById('show').addEventListener('click', function () {
      var f = document.getElementById('senha');
      var showing = f.type === 'text';
      f.type = showing ? 'password' : 'text';
      this.textContent = showing ? 'Mostrar' : 'Ocultar';
    });
  </script>`);
}

function setupPage() {
  return shell('Configuração pendente', `
  <h1>Configuração pendente</h1>
  <p class="small">Nenhum usuário foi configurado no servidor. Defina as variáveis de ambiente
  <code>APP_USER</code> e <code>APP_PASSWORD</code> (ou <code>APP_USERS</code> no formato
  <code>ana:senha1,bruno:senha2</code>) e também <code>SESSION_SECRET</code>, depois reinicie o app.</p>`);
}
