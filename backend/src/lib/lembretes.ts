import { offsetDoFuso, type GradeHoraria } from '../config/gradeHoraria.js';
import { gradeAtual } from '../services/gradeHoraria.service.js';
import { notificarLembrete, type LembretePush } from '../services/notificacao.service.js';
import { aoRegistrarMudancas } from './changeFeed.js';
import { logger } from './logger.js';
import { prisma } from './prisma.js';
import { isPushConfigured } from './webPush.js';

/**
 * Push reminders: a teacher's own loan near and past its expected return, a reservation about to start, and, for
 * administrators, what is still out when a shift ends.
 *
 * The open loans live in memory and are read again only at boot and after a loan changes (the database is awake then
 * anyway), so the clock below never wakes the Neon compute. Assumes a single API process, like changeFeed.ts.
 */
export const ANTES_DA_DEVOLUCAO_MS = 10 * 60_000;
export const ANTES_DA_RESERVA_MS = 15 * 60_000;
/** A reminder this late (restart, sleeping host) is still worth sending; an older one is dropped. */
export const TOLERANCIA_MS = 5 * 60_000;
const INTERVALO_MS = 30_000;
const DIA_MS = 24 * 60 * 60_000;

export interface EmprestimoAgenda {
  id: number;
  responsavelId: number;
  status: 'ABERTO' | 'AGENDADO';
  criadoEm: number;
  retirada: number;
  inicio: number | null;
  prevista: number | null;
  itens: Array<{ nome: string; quantidade: number }>;
}

interface Lembrete {
  /** Includes the time, so a changed deadline gets its own reminder. */
  chave: string;
  quando: number;
  push: LembretePush;
}

/** Reminders of the teachers' own loans. */
export function lembretesDosEmprestimos(emprestimos: EmprestimoAgenda[]): Lembrete[] {
  const lista: Lembrete[] = [];
  for (const e of emprestimos) {
    const incluir = (tipo: 'RESERVA_PROXIMA' | 'DEVOLUCAO_PROXIMA' | 'DEVOLUCAO_ATRASADA', quando: number, hora: number) => {
      // A loan made inside the notice window does not need to be told right away what was just chosen.
      if (quando <= e.criadoEm || (e.status === 'ABERTO' && quando <= e.retirada)) return;
      lista.push({ chave: `${tipo}:${e.id}:${hora}`, quando, push: { tipo, responsavelId: e.responsavelId, emprestimoId: e.id, hora, itens: e.itens } });
    };
    if (e.status === 'AGENDADO') {
      if (e.inicio !== null) incluir('RESERVA_PROXIMA', e.inicio - ANTES_DA_RESERVA_MS, e.inicio);
    } else if (e.prevista !== null) {
      incluir('DEVOLUCAO_PROXIMA', e.prevista - ANTES_DA_DEVOLUCAO_MS, e.prevista);
      incluir('DEVOLUCAO_ATRASADA', e.prevista, e.prevista);
    }
  }
  return lista;
}

/** Shift that ended within the tolerance before `agora`, Monday to Friday in school time. */
export function turnoEncerrado(agora: number, grade: GradeHoraria): { turno: GradeHoraria['turnos'][number]['id']; fim: number } | null {
  const offsetMs = offsetDoFuso(agora, grade.fuso) * 60_000;
  const local = agora + offsetMs;
  const diaSemana = new Date(local).getUTCDay();
  if (diaSemana === 0 || diaSemana === 6) return null;
  const meiaNoite = Math.floor(local / DIA_MS) * DIA_MS - offsetMs;
  for (const turno of grade.turnos) {
    const [h, m] = turno.aulas[turno.aulas.length - 1].fim.split(':').map(Number);
    const fim = meiaNoite + (h * 60 + m) * 60_000;
    if (agora >= fim && agora - fim < TOLERANCIA_MS) return { turno: turno.id, fim };
  }
  return null;
}

export function resumoDoTurno(emprestimos: EmprestimoAgenda[], agora: number, grade: GradeHoraria): Lembrete | null {
  const encerrado = turnoEncerrado(agora, grade);
  const abertos = emprestimos.filter((e) => e.status === 'ABERTO');
  if (!encerrado || !abertos.length) return null;
  return {
    chave: `RESUMO_TURNO:${encerrado.fim}`,
    quando: encerrado.fim,
    push: {
      tipo: 'RESUMO_TURNO', turno: encerrado.turno, emUso: abertos.length,
      atrasados: abertos.filter((e) => e.prevista !== null && e.prevista <= agora).length,
    },
  };
}

export async function carregarAgenda(): Promise<EmprestimoAgenda[]> {
  const linhas = await prisma.emprestimo.findMany({
    where: { status: { in: ['ABERTO', 'AGENDADO'] } },
    select: {
      id: true, responsavelId: true, status: true, createdAt: true, dataRetirada: true, dataAgendada: true, dataPrevistaDevolucao: true,
      itens: { select: { quantidade: true, quantidadeDevolvida: true, equipamento: { select: { modelo: true, categoria: { select: { nome: true } } } } } },
    },
  });
  return linhas.map((e) => ({
    id: e.id,
    responsavelId: e.responsavelId,
    status: e.status as EmprestimoAgenda['status'],
    criadoEm: e.createdAt.getTime(),
    retirada: e.dataRetirada.getTime(),
    inicio: e.dataAgendada?.getTime() ?? null,
    prevista: e.dataPrevistaDevolucao?.getTime() ?? null,
    itens: e.itens
      .map((i) => ({ nome: `${i.equipamento.categoria.nome} ${i.equipamento.modelo}`.trim(), quantidade: i.quantidade - i.quantidadeDevolvida }))
      .filter((i) => i.quantidade > 0),
  }));
}

/** One clock with its own state, so tests can drive it. */
export function criarLembretes(
  carregar: () => Promise<EmprestimoAgenda[]> = carregarAgenda,
  enviar: (push: LembretePush) => Promise<void> = notificarLembrete,
  grade: () => Promise<GradeHoraria> = gradeAtual,
) {
  let agenda: EmprestimoAgenda[] = [];
  let recarregar = true;
  let ocupado = false;
  const enviados = new Map<string, number>();

  async function verificar(agora: number = Date.now()): Promise<void> {
    if (ocupado) return;
    ocupado = true;
    try {
      if (recarregar) {
        // Cleared first: a change during the read asks for another one.
        recarregar = false;
        try {
          agenda = await carregar();
        } catch (error) {
          recarregar = true;
          throw error;
        }
      }
      for (const [chave, quando] of enviados) if (agora - quando > DIA_MS) enviados.delete(chave);
      const resumo = resumoDoTurno(agenda, agora, await grade());
      const devidos = [...lembretesDosEmprestimos(agenda), ...(resumo ? [resumo] : [])]
        .filter(({ chave, quando }) => quando <= agora && agora - quando < TOLERANCIA_MS && !enviados.has(chave));
      let falha: unknown;
      for (const { chave, quando, push } of devidos) {
        enviados.set(chave, quando);
        try {
          await enviar(push);
        } catch (error) {
          // Nobody got it (the recipients could not be read): the next tick tries again, within TOLERANCIA_MS.
          enviados.delete(chave);
          falha = error;
        }
      }
      if (falha) throw falha;
    } finally {
      ocupado = false;
    }
  }

  return { verificar, marcarMudanca: () => { recarregar = true; } };
}

/** Started by server.ts only, so tests and scripts have no clock running. */
export function iniciarLembretes(): void {
  if (!isPushConfigured()) return;
  const lembretes = criarLembretes();
  aoRegistrarMudancas((entidades) => { if (entidades.has('Emprestimo')) lembretes.marcarMudanca(); });
  const rodar = () => {
    lembretes.verificar().catch((error: unknown) => {
      logger.error('Falha ao verificar lembretes.', { error: error instanceof Error ? error.name : 'erro desconhecido' });
    });
  };
  rodar();
  setInterval(rodar, INTERVALO_MS).unref();
}
