/**
 * Regra de dia anterior — agenda
 *
 * O profissional fecha a comanda no mesmo dia. Depois que o dia vira, só o dono
 * (role OWNER) altera, cria ou exclui atendimento de dia passado. Isso evita que
 * um atendimento de ontem seja reaberto, lançado ou apagado sem o dono saber.
 *
 * Datas de agendamento são gravadas em UTC representando o DIA (00:00Z ou 12:00Z),
 * então a comparação é feita por string YYYY-MM-DD — o mesmo padrão usado nas
 * demais rotas (dashboard, cron de faltas).
 */

/** Data de hoje no fuso de Brasília, no formato YYYY-MM-DD. */
export function brTodayStr(now: Date = new Date()) {
  return new Intl.DateTimeFormat("sv", { timeZone: "America/Sao_Paulo" }).format(now);
}

/** Dia do agendamento (gravado em UTC), no formato YYYY-MM-DD. */
export function appointmentDayStr(date: Date) {
  return date.toISOString().split("T")[0];
}

/** true quando o dia do agendamento já passou em relação a hoje (fuso de Brasília). */
export function isPastDay(date: Date | string, now: Date = new Date()) {
  const day = typeof date === "string" ? date : appointmentDayStr(date);
  return day < brTodayStr(now);
}

export const PAST_DAY_EDIT_MESSAGE =
  "Atendimento de dia anterior só pode ser alterado pelo dono da barbearia.";

export const PAST_DAY_CREATE_MESSAGE =
  "Atendimento em dia anterior só pode ser lançado pelo dono da barbearia.";

/**
 * Falta registrada é do cliente e fica no histórico dele. Reabrir, mudar ou
 * excluir um atendimento marcado como falta é só do dono — vale tanto para a
 * falta que o fecha-dia marca às 23:59 quanto para a que o profissional marcou
 * na mão, inclusive no mesmo dia.
 */
export const NO_SHOW_LOCK_MESSAGE =
  "Falta registrada só pode ser alterada pelo dono da barbearia.";
