/**
 * School timetable: the single source for lesson-based return deadlines. The app reads it from
 * GET /auth/session-capabilities to offer "1 aula / 2 aulas / 3 aulas"; the API uses it to cap a teacher's
 * immediate loan at the end of the school day. Breaks are the gaps between consecutive lessons.
 */
export interface Aula {
  inicio: string; // HH:MM, school local time
  fim: string;
}

export interface Turno {
  id: 'manha' | 'tarde' | 'noite';
  aulas: Aula[];
}

export interface GradeHoraria {
  fuso: string;
  turnos: Turno[];
}

const aulas = (...pares: Array<[string, string]>): Aula[] => pares.map(([inicio, fim]) => ({ inicio, fim }));

export const GRADE_HORARIA: GradeHoraria = {
  fuso: 'America/Sao_Paulo',
  turnos: [
    {
      id: 'manha',
      aulas: aulas(['07:00', '07:50'], ['07:50', '08:40'], ['08:40', '09:30'], ['09:30', '10:20'], ['10:40', '11:30'], ['11:30', '12:20']),
    },
    {
      id: 'tarde',
      aulas: aulas(['13:00', '13:50'], ['13:50', '14:40'], ['14:40', '15:30'], ['15:30', '16:20'], ['16:40', '17:30'], ['17:30', '18:20']),
    },
    {
      id: 'noite',
      aulas: aulas(['19:00', '19:50'], ['19:50', '20:40'], ['21:00', '21:50'], ['21:50', '22:40']),
    },
  ],
};

function minutosDoDia(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** UTC offset of `fuso` at `instante`, in minutes (e.g. -180 for America/Sao_Paulo). */
export function offsetDoFuso(instante: number, fuso: string): number {
  const nome = new Intl.DateTimeFormat('en-US', { timeZone: fuso, timeZoneName: 'longOffset' })
    .formatToParts(new Date(instante))
    .find((parte) => parte.type === 'timeZoneName')?.value ?? 'GMT';
  const partes = /GMT([+-])(\d{2}):(\d{2})/.exec(nome);
  return partes ? (partes[1] === '-' ? -1 : 1) * (Number(partes[2]) * 60 + Number(partes[3])) : 0;
}

/**
 * End of the last lesson of the school day that contains `agora` (epoch ms). Uses the offset at `agora` for the whole
 * day: exact for zones without daylight saving time, such as America/Sao_Paulo since 2019.
 */
export function fimDoDiaEscolar(agora: number, grade: GradeHoraria = GRADE_HORARIA): number {
  const offsetMs = offsetDoFuso(agora, grade.fuso) * 60_000;
  const local = new Date(agora + offsetMs);
  const meiaNoiteLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs;
  const ultimoFim = Math.max(...grade.turnos.flatMap((turno) => turno.aulas.map((aula) => minutosDoDia(aula.fim))));
  return meiaNoiteLocal + ultimoFim * 60_000;
}
