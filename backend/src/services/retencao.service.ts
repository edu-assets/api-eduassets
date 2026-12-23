import { registrarMudancas } from '../lib/changeFeed.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { limparSessoesVencidas } from '../lib/sessoesEncerradas.js';

const DIA_MS = 24 * 60 * 60 * 1000;
const MESES_PADRAO = 12;

/** RETENCAO_NOMES_MESES: months a closed loan keeps the borrower's name. 0 keeps it forever. */
export function mesesDeRetencao(env: NodeJS.ProcessEnv = process.env): number {
  const valor = env.RETENCAO_NOMES_MESES?.trim();
  if (!valor) return MESES_PADRAO;
  const meses = Number(valor);
  if (!Number.isInteger(meses) || meses < 0 || meses > 120) throw new Error('RETENCAO_NOMES_MESES deve ser um inteiro de 0 a 120.');
  return meses;
}

/**
 * Erases who borrowed and the notes of loans closed before the limit. The loan itself (equipment, quantities, dates,
 * responsible person) stays, so history and reports keep their numbers. A borrower who is the responsible person is kept.
 */
export async function anonimizarEmprestimosAntigos(meses: number, agora: Date = new Date()): Promise<number> {
  if (meses === 0) return 0;
  const corte = new Date(agora);
  corte.setUTCMonth(corte.getUTCMonth() - meses);
  const alterados = await prisma.$executeRaw`
    UPDATE "Emprestimo" AS e
    SET "solicitanteNome" = CASE WHEN e."solicitanteNome" = r."nome" THEN e."solicitanteNome" ELSE 'Aluno' END,
        "observacao" = NULL,
        "notaResolucao" = NULL,
        "anonimizadoEm" = ${agora}
    FROM "Responsavel" AS r
    WHERE r."id" = e."responsavelId"
      AND e."anonimizadoEm" IS NULL
      AND e."status" IN ('DEVOLVIDO', 'NAO_RETIRADO')
      AND COALESCE(e."dataDevolucao", e."dataPrevistaDevolucao", e."dataRetirada") < ${corte}`;
  if (alterados > 0) registrarMudancas(['Emprestimo']);
  return alterados;
}

/** Runs at boot and once a day. Started by server.ts only. */
export function iniciarRetencao(): void {
  const meses = mesesDeRetencao();
  const rodar = async () => {
    try {
      const alterados = await anonimizarEmprestimosAntigos(meses);
      await limparSessoesVencidas();
      if (alterados > 0) logger.info('Nomes de empréstimos antigos apagados.', { alterados });
    } catch (error) {
      // The code (Prisma P#### or SQLSTATE) names the cause; messages may embed data and are never logged.
      const { code, meta } = error as { code?: unknown; meta?: { code?: unknown } };
      logger.error('Falha ao apagar nomes de empréstimos antigos.', {
        error: error instanceof Error ? error.name : 'erro desconhecido', codigo: code ?? null, codigoBanco: meta?.code ?? null,
      });
    }
  };
  void rodar();
  setInterval(() => void rodar(), DIA_MS).unref();
}
