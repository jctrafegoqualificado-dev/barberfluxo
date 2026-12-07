import { describe, it, expect } from "vitest";
import { brTodayStr, appointmentDayStr, isPastDay } from "@/lib/past-day";

// Referência: 16/09/2026 às 23:59 em Brasília = 17/09/2026 02:59 UTC.
// É nesse instante que o fecha-dia roda, e "hoje" ainda precisa ser dia 16.
const ENDS_OF_DAY_BRT = new Date("2026-09-17T02:59:00.000Z");
const MIDDAY_BRT = new Date("2026-09-16T15:00:00.000Z");

describe("brTodayStr", () => {
  it("usa o dia de Brasília, não o do UTC, às 23:59", () => {
    expect(brTodayStr(ENDS_OF_DAY_BRT)).toBe("2026-09-16");
  });

  it("acerta o dia no meio da tarde", () => {
    expect(brTodayStr(MIDDAY_BRT)).toBe("2026-09-16");
  });
});

describe("appointmentDayStr", () => {
  it("lê o dia gravado em UTC, com hora 00:00 ou 12:00", () => {
    expect(appointmentDayStr(new Date("2026-09-16T00:00:00.000Z"))).toBe("2026-09-16");
    expect(appointmentDayStr(new Date("2026-09-16T12:00:00.000Z"))).toBe("2026-09-16");
  });
});

describe("isPastDay", () => {
  it("libera o atendimento de hoje", () => {
    expect(isPastDay(new Date("2026-09-16T12:00:00.000Z"), MIDDAY_BRT)).toBe(false);
  });

  it("libera o atendimento de hoje mesmo às 23:59, quando o UTC já virou", () => {
    expect(isPastDay(new Date("2026-09-16T12:00:00.000Z"), ENDS_OF_DAY_BRT)).toBe(false);
  });

  it("trava o atendimento de ontem", () => {
    expect(isPastDay(new Date("2026-09-15T12:00:00.000Z"), MIDDAY_BRT)).toBe(true);
  });

  it("libera o atendimento de amanhã", () => {
    expect(isPastDay(new Date("2026-09-17T12:00:00.000Z"), MIDDAY_BRT)).toBe(false);
  });

  it("aceita a data como string YYYY-MM-DD", () => {
    expect(isPastDay("2026-09-15", MIDDAY_BRT)).toBe(true);
    expect(isPastDay("2026-09-16", MIDDAY_BRT)).toBe(false);
  });
});
