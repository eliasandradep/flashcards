# Flashcards para concursos

Importa PDFs de flashcards (tabelas de pergunta e resposta), ou recebe cartões escritos à mão,
e organiza o estudo por **concurso › disciplina › assunto**. Cada assunto tem um PDF e quantos
cartões próprios você quiser (antes ou depois do PDF). Funciona no computador, no celular e
no tablet, e pode ser instalado na tela inicial. O acesso é protegido por usuário e senha.

As revisões seguem as regras do Anki: algoritmo SM-2 com as opções padrão de um baralho novo
(etapas de 1 e 10 min, graduação em 1 dia, "Fácil" em 4 dias, facilidade inicial de 250%,
20 cartões novos por dia em cada assunto) e os botões De novo, Difícil, Bom e Fácil (teclas 1 a 4).
Os detalhes estão em `srs.js`.

## Usuários e senhas

O login é verificado no servidor. Os usuários ficam em variáveis de ambiente, e não no código:

| Variável | Para que serve |
| --- | --- |
| `APP_USER` e `APP_PASSWORD` | um único usuário |
| `APP_USERS` | vários usuários: `elias:senha1,maria:senha2` (a senha não pode ter vírgula) |
| `SESSION_SECRET` | texto longo e aleatório que assina as sessões (obrigatório na prática) |

Para gerar um `SESSION_SECRET`:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

- A sessão dura 30 dias. Trocar a senha de um usuário encerra as sessões dele em todos os aparelhos.
- Trocar o `SESSION_SECRET` encerra as sessões de todos.
- Depois de 8 tentativas erradas, o login fica bloqueado por 15 minutos para aquele IP.
- Cada usuário tem os próprios concursos e o próprio histórico de estudo, mesmo dividindo o aparelho.
  Os dados ficam no navegador de cada aparelho. Use **Exportar/Importar** no menu para levá-los a outro aparelho.

## Rodar no computador

1. Instale o Node.js 20 ou mais novo.
2. Copie `.env.example` para `.env` e preencha o usuário, a senha e o `SESSION_SECRET`.
3. Rode `npm install` e depois `npm run dev`.
4. Abra `http://localhost:8080`. O terminal também mostra o endereço para abrir no celular pela mesma rede Wi-Fi.

## Publicar no Railway

1. Suba o projeto para um repositório no GitHub. O `.gitignore` já impede que o `.env` vá junto.
2. No Railway, crie um projeto com **Deploy from GitHub repo** e escolha o repositório.
3. Em **Variables**, cadastre `APP_USER`, `APP_PASSWORD` (ou `APP_USERS`) e `SESSION_SECRET`.
4. Em **Settings › Networking**, clique em **Generate Domain** para ter o endereço `https://…`.

O Railway roda `npm start` (o `server.js`) e define a porta sozinho.

## Publicar no Vercel

1. Suba o projeto para um repositório no GitHub.
2. No Vercel, use **Add New › Project** e importe o repositório.
   - Framework Preset: **Other**.
   - Deixe Build Command e Output Directory vazios.
3. Em **Environment Variables**, cadastre as mesmas variáveis do Railway.
4. Clique em **Deploy**.

No Vercel, quem protege o app é o `middleware.js`, que usa a mesma lógica do `auth.js`.
O `server.js` não é enviado para lá (`.vercelignore`).

Depois de mudar as variáveis no Vercel, faça um novo deploy para que elas valham.

## Os mesmos dados em todos os aparelhos (sincronização)

Os flashcards, o histórico de estudo e a organização (concursos, disciplinas e assuntos) ficam
guardados na conta de cada usuário no servidor. Entrando com o mesmo usuário no computador e no
celular, os dois veem os mesmos dados. Sem internet, o app continua funcionando e envia as mudanças
quando a conexão voltar; se os dois aparelhos mudaram algo nesse meio-tempo, as mudanças são unidas.

O rodapé do menu lateral mostra a situação: "Sincronizado com a sua conta", "Sem internet"…

**Vercel** — precisa de um banco Redis (gratuito):

1. No projeto, abra **Storage › Create Database** (ou **Marketplace**) e escolha **Upstash › Redis**.
2. Crie o banco (plano gratuito) e conecte-o ao projeto (todos os ambientes).
   O Vercel cria sozinho as variáveis `KV_REST_API_URL` e `KV_REST_API_TOKEN`.
3. Faça um novo deploy (**Deployments › ⋯ › Redeploy**).

**Railway / computador** — sem Redis, os dados ficam em arquivos na pasta `data/` (ou em `DATA_DIR`).
No Railway, crie um **Volume** e aponte `DATA_DIR` para ele; sem volume, os dados somem a cada deploy.
Também é possível usar o mesmo Redis da Upstash, cadastrando `KV_REST_API_URL` e `KV_REST_API_TOKEN`.

## Instalar no celular ou tablet

Abra o endereço `https://…` publicado e entre com usuário e senha.

- **iPhone/iPad (Safari):** toque em Compartilhar › **Adicionar à Tela de Início**.
- **Android (Chrome):** abra o menu › **Instalar app**.

## Arquivos

| Arquivo | Função |
| --- | --- |
| `index.html`, `styles.css`, `app.js` | interface do app |
| `parser.js` | lê o PDF e reconstrói as tabelas como flashcards |
| `lib/` | pdf.js (leitor de PDF), incluído para funcionar sem internet |
| `auth.js` | login, sessão e proteção das rotas (comum ao Railway e ao Vercel) |
| `storage.js`, `file-store.js` | dados de cada usuário no servidor (Redis ou arquivos) |
| `sync.js` | junta as mudanças de dois aparelhos |
| `srs.js`, `charts.js` | revisão espaçada e gráficos dos painéis |
| `server.js` | servidor Node (Railway e uso local) |
| `middleware.js` | proteção no Vercel |
| `sw.js`, `manifest.webmanifest`, `icons/` | instalação na tela inicial e modo offline |
