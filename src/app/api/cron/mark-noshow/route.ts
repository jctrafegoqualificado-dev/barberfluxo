import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { setCronHealth } from "@/lib/cron-health";
import { brTodayStr } from "@/lib/past-day";

/**
 * Fecha-dia — Multi-Tenant
 *
 * Roda às 23:59 de Brasília (02:59 UTC, ver vercel.json) e marca como NO_SHOW
 * todo agendamento que terminou o dia sem a comanda fechada:
 *  - Está CONFIRMED ou PENDING
 *  - É de hoje ou de algum dia anterior (sobra que escapou de um ciclo)
 *  - Pertence a uma barbearia com autoNoShowEnabled = true
 *
 * A falta fica registrada (histórico do cliente, risco de falta e relatórios) e
 * o horário sai da lista de atendimentos em aberto. O dono ainda pode reabrir o
 * atendimento pela agenda se o profissional esqueceu de fechar uma comanda.
 */
export async function GET(req: NextRequest) {
  const startedAt = Date.now();
  try {
    // CVE-5: CRON_SECRET ausente bloqueia o endpoint (nunca silencia a proteção)
    const CRON_SECRET = process.env.CRON_SECRET;
    if (!CRON_SECRET) {
      console.error("[fecha-dia] CRON_SECRET não configurado — endpoint bloqueado");
      return NextResponse.json({ error: "Misconfigured" }, { status: 500 });
    }
    const authHeader = req.headers.get("authorization");
    const querySecret = req.nextUrl.searchParams.get("secret");
    const providedSecret = authHeader?.replace("Bearer ", "") || querySecret;
    if (providedSecret !== CRON_SECRET) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Barbearias com o fecha-dia ligado
    const shops = await prisma.barbershop.findMany({
      where: { autoNoShowEnabled: true, active: true },
      select: { id: true },
    });

    if (shops.length === 0) {
      const empty = { marked: 0, shops: 0 };
      await setCronHealth("mark-noshow", "ok", Date.now() - startedAt, empty);
      return NextResponse.json({ ok: true, ...empty });
    }

    // Fim do dia em Brasília: tudo que é de hoje para trás entra no corte.
    // O job roda às 02:59 UTC, quando em Brasília ainda é 23:59 do dia anterior —
    // por isso "hoje" aqui já é o dia que está terminando.
    const todayStr = brTodayStr();
    const [year, month, day] = todayStr.split("-").map(Number);
    const endOfToday = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));

    let totalMarked = 0;

    for (const shop of shops) {
      const { count } = await prisma.appointment.updateMany({
        where: {
          barbershopId: shop.id,
          status: { in: ["CONFIRMED", "PENDING"] },
          date: { lte: endOfToday },
        },
        data: { status: "NO_SHOW" },
      });

      if (count > 0) {
        totalMarked += count;
        console.log(`[fecha-dia] Barbearia ${shop.id}: ${count} marcados como falta`);
      }
    }

    console.log(`[fecha-dia] ${todayStr}: ${totalMarked} faltas em ${shops.length} barbearias`);
    const result = { marked: totalMarked, shops: shops.length, day: todayStr };
    await setCronHealth("mark-noshow", "ok", Date.now() - startedAt, result);
    return NextResponse.json({ ok: true, ...result });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Erro interno";
    await setCronHealth("mark-noshow", "error", Date.now() - startedAt, { error: msg });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
