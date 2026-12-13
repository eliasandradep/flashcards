/*
 * Vercel: este middleware roda antes de qualquer arquivo ser entregue.
 * Sem login válido, mostra a tela de login; com login, segue para o arquivo pedido.
 * A lógica é a mesma do servidor Node (auth.js).
 */
import { next } from '@vercel/functions';
import { handle } from './auth.js';

export default async function middleware(request) {
  const response = await handle(request, process.env);
  return response || next();
}
