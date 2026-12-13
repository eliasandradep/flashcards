/*
 * Guarda os dados de cada usuário em arquivos (servidor Node: uso local ou Railway).
 * No Railway, monte um Volume e aponte DATA_DIR para ele; sem volume, os arquivos somem a cada deploy.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export function fileStore(dir) {
  let queue = Promise.resolve();
  // Uma operação por vez: a leitura e a gravação de um pedido não se misturam com as de outro
  const exclusive = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const file = (user) => path.join(dir, encodeURIComponent(user) + '.json');

  async function read(user) {
    try {
      const text = await fs.readFile(file(user), 'utf8');
      const { rev, data } = JSON.parse(text);
      return { rev: Number(rev || 0), data: data == null ? null : JSON.stringify(data) };
    } catch (err) {
      if (err.code === 'ENOENT') return { rev: 0, data: null };
      throw err;
    }
  }

  return {
    get: (user) => exclusive(() => read(user)),
    put: (user, baseRev, text) => exclusive(async () => {
      const current = await read(user);
      if (current.rev !== baseRev) return { ok: false, rev: current.rev };
      const rev = current.rev + 1;
      await fs.mkdir(dir, { recursive: true });
      const tmp = file(user) + '.tmp';
      await fs.writeFile(tmp, `{"rev":${rev},"data":${text}}`);
      await fs.rename(tmp, file(user)); // troca o arquivo de uma vez (nunca fica pela metade)
      return { ok: true, rev };
    }),
  };
}
