/**
 * Reservation limits of a teacher account (owner decision 22/12/2026). Besides these, a teacher's reservation starts
 * and ends on the same school day. The app reads them from GET /auth/session-capabilities.
 */
export const LIMITES_PROFESSOR = {
  /** Schedules whose window has not ended yet, per responsible person. */
  reservasFuturas: 5,
  /** Units of one model in one reservation. */
  unidadesPorModelo: 40,
} as const;
