import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth, requireActiveSubscription } from "@/lib/auth";
import { sendWhatsAppNotification, notifyBarberNewAppointment, notifyBarberAppointmentMoved, welcomeMessage } from "@/lib/notifications";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { logAudit, getClientIp } from "@/lib/audit";
import { onlyDigits, phoneVariants } from "@/lib/phone";
import { findClientOverlap } from "@/lib/appointments";
import { brTodayStr, isPastDay, PAST_DAY_EDIT_MESSAGE, PAST_DAY_CREATE_MESSAGE, NO_SHOW_LOCK_MESSAGE } from "@/lib/past-day";
import { notifyWaitlistSlotOpened, markWaitlistBooked } from "@/lib/waitlist";

export async function GET(req: NextRequest) {
  try {
    const payload = requireAuth(req, ["OWNER", "BARBER"]);
    const barbershopId = payload.barbershopId!;
    const { searchParams } = new URL(req.url);
    const date = searchParams.get("date");
    const barberId = searchParams.get("barberId");

    const where: Record<string, unknown> = { barbershopId };
    if (date) {
      const startOfDay = new Date(date + "T00:00:00Z");
      const endOfDay = new Date(date + "T23:59:59.999Z");
      where.date = { gte: startOfDay, lte: endOfDay };
    }
    // Intervalo (visão Semana da agenda): ?from=AAAA-MM-DD&to=AAAA-MM-DD, no máximo 14 dias
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    if (!date && from && to) {
      const ok = /^\d{4}-\d{2}-\d{2}$/;
      if (!ok.test(from) || !ok.test(to) || to < from || (Date.parse(to) - Date.parse(from)) / 86_400_000 > 13) {
        return NextResponse.json({ error: "Intervalo inválido (até 14 dias)" }, { status: 400 });
      }
      where.date = { gte: new Date(from + "T00:00:00Z"), lte: new Date(to + "T23:59:59.999Z") };
    }
    if (barberId) where.barberId = barberId;
    if (payload.role === "BARBER") {
      const barber = await prisma.barber.findUnique({ where: { userId: payload.id } });
      if (barber) where.barberId = barber.id;
    }

    const appointments = await prisma.appointment.findMany({
      where,
      include: {
        client: { select: { id: true, name: true, phone: true } },
        barber: { include: { user: { select: { name: true } } } },
        service: true,
        services: { include: { service: { select: { id: true, name: true, price: true, duration: true } } } },
        subscription: { select: { id: true, status: true, usesThisCycle: true, plan: { select: { name: true, maxUses: true, planServices: { select: { serviceId: true } } } } } },
      },
      orderBy: [{ date: "asc" }, { startTime: "asc" }],
    });
    return NextResponse.json({ appointments });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Erro interno";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const payload = requireAuth(req, ["OWNER", "BARBER"]);
    const barbershopId = payload.barbershopId!;
    const body = await req.json();
    const { id, status, paymentMethod, serviceIds, extraPrice, extraPaymentMethod, discountPercent, subscriptionId: overrideSubscriptionId } = body;

    // ── Travas do profissional: dia anterior e falta registrada ──
    // O profissional fecha a comanda no mesmo dia; depois disso a alteração passa
    // pelo dono. E falta registrada é do cliente — só o dono reverte.
    // Uma consulta a mais só para quem não é OWNER.
    if (payload.role !== "OWNER") {
      const target = await prisma.appointment.findFirst({
        where: { id, barbershopId },
        select: { date: true, status: true },
      });
      if (!target) {
        return NextResponse.json({ error: "Agendamento não encontrado" }, { status: 404 });
      }
      if (isPastDay(target.date)) {
        return NextResponse.json({ error: PAST_DAY_EDIT_MESSAGE }, { status: 403 });
      }
      if (target.status === "NO_SHOW") {
        return NextResponse.json({ error: NO_SHOW_LOCK_MESSAGE }, { status: 403 });
      }
    }

    // ── Edição de serviços da comanda ──
    if (Array.isArray(serviceIds) && serviceIds.length > 0) {
      const services = await prisma.service.findMany({
        where: { id: { in: serviceIds }, barbershopId, active: true },
      });
      if (services.length !== serviceIds.length) {
        return NextResponse.json({ error: "Um ou mais serviços não encontrados" }, { status: 404 });
      }

      const totalPrice = services.reduce((sum, s) => sum + s.price, 0);
      const totalDuration = services.reduce((sum, s) => sum + s.duration, 0);

      const current = await prisma.appointment.findUnique({
        where: { id },
        include: {
          service: { select: { id: true, name: true } },
          services: { select: { service: { select: { id: true, name: true } } } },
        },
      });
      if (!current || current.barbershopId !== barbershopId) {
        return NextResponse.json({ error: "Agendamento não encontrado" }, { status: 404 });
      }
      const beforeServices = current.services.length > 0
        ? current.services.map((s) => s.service)
        : current.service ? [current.service] : [];

      const [h, m] = current.startTime.split(":").map(Number);
      const endMin = h * 60 + m + totalDuration;
      const endTime = `${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`;

      await prisma.$transaction(async (tx) => {
        await tx.appointment.update({
          where: { id },
          data: {
            price: totalPrice,
            endTime,
            serviceId: services[0].id,
            ...(status ? { status } : {}),
            ...(paymentMethod ? { paymentMethod } : {}),
          },
        });
        await tx.appointmentService.deleteMany({ where: { appointmentId: id } });
        await tx.appointmentService.createMany({
          data: services.map((s) => ({
            appointmentId: id,
            serviceId: s.id,
            price: s.price,
            duration: s.duration,
          })),
        });
      });

      // ── Audit: troca de serviços da comanda ──
      // Os serviços de assinante entram na divisão do pool (cada serviço do plano conta 1),
      // então toda troca fica registrada com quem fez, quando e o que era antes.
      const idsKey = (list: { id: string }[]) => list.map((s) => s.id).sort().join(",");
      if (idsKey(beforeServices) !== idsKey(services)) {
        void logAudit({
          barbershopId,
          userId:    payload.id,
          userEmail: payload.email,
          userRole:  payload.role,
          action:    "SERVICES_CHANGE",
          entity:    "Appointment",
          entityId:  id,
          diff: {
            before: { services: beforeServices.map((s) => s.name), price: current.price, status: current.status },
            after:  { services: services.map((s) => s.name), price: totalPrice, status: status ?? current.status },
          },
          ip: getClientIp(req),
        });
      }

      const updated = await prisma.appointment.findUnique({
        where: { id },
        include: {
          client: { select: { id: true, name: true, phone: true } },
          barber: { include: { user: { select: { name: true } } } },
          service: true,
          subscription: true,
          services: { include: { service: { select: { id: true, name: true, price: true, duration: true } } } },
        },
      });
      return NextResponse.json({ appointment: updated });
    }

    // ── Mover agendamento (drag & drop) ──
    if (body.startTime !== undefined) {
      const current = await prisma.appointment.findUnique({
        where: { id },
        include: {
          client: { select: { name: true, phone: true } },
          barbershop: { select: { name: true } },
        },
      });
      if (!current || current.barbershopId !== barbershopId) {
        return NextResponse.json({ error: "Agendamento não encontrado" }, { status: 404 });
      }
      const newBarberId: string = body.barberId || current.barberId;
      const [sh, sm] = (body.startTime as string).split(":").map(Number);
      const [csh, csm] = current.startTime.split(":").map(Number);
      const [ceh, cem] = current.endTime.split(":").map(Number);
      const duration = (ceh * 60 + cem) - (csh * 60 + csm);
      const endMins = sh * 60 + sm + duration;
      const newEndTime = `${String(Math.floor(endMins / 60)).padStart(2, "0")}:${String(endMins % 60).padStart(2, "0")}`;

      // A remarcação não validava nada: dava para soltar um card em cima de outro
      // e recriar por arrasto exatamente o conflito que a criação já bloqueia.
      if (!body.force) {
        const barberBusy = await prisma.appointment.findFirst({
          where: {
            id: { not: id },
            barberId: newBarberId,
            date: current.date,
            status: { notIn: ["CANCELLED"] },
            startTime: { lt: newEndTime },
            endTime: { gt: body.startTime as string },
          },
          select: { id: true },
        });
        if (barberBusy) {
          return NextResponse.json(
            { error: "CONFLICT", message: "O profissional já possui um agendamento neste horário." },
            { status: 409 }
          );
        }

        const overlap = await findClientOverlap({
          clientId: current.clientId,
          barbershopId,
          date: current.date,
          startTime: body.startTime as string,
          endTime: newEndTime,
          excludeAppointmentId: id,
        });
        if (overlap) {
          return NextResponse.json(
            {
              error: "CLIENT_OVERLAP",
              message: `${current.client.name} já tem um horário às ${overlap.startTime} com ${overlap.barberName}. Deseja mover mesmo assim?`,
            },
            { status: 409 }
          );
        }
      }

      await prisma.appointment.update({
        where: { id },
        data: { startTime: body.startTime, endTime: newEndTime, barberId: newBarberId },
      });

      const dateLabel = format(new Date(current.date), "dd/MM/yyyy", { locale: ptBR });

      // Sem este registro não havia como investigar quem moveu um agendamento —
      // era exatamente a lacuna que impedia responder às reclamações de horário.
      void logAudit({
        barbershopId,
        userId:    payload.id,
        userEmail: payload.email,
        userRole:  payload.role,
        action:    "UPDATE",
        entity:    "Appointment",
        entityId:  id,
        diff: {
          before: { startTime: current.startTime, endTime: current.endTime, barberId: current.barberId },
          after:  { startTime: body.startTime, endTime: newEndTime, barberId: newBarberId },
        },
        ip: getClientIp(req),
      });

      // O barbeiro também precisa saber: a mensagem que ele recebeu na criação
      // continua dizendo o horário antigo.
      void notifyBarberAppointmentMoved({
        barbershopId,
        fromBarberId: current.barberId,
        toBarberId:   newBarberId,
        clientName:   current.client.name,
        dateLabel,
        fromStartTime: current.startTime,
        toStartTime:   body.startTime as string,
        changedByUserId: payload.id,
      });

      if (current.client.phone) {
        const dateFormatted = format(new Date(current.date), "dd/MM", { locale: ptBR });
        const rescheduleMsg = `🔄 *Agendamento Remarcado*\n\nOlá *${current.client.name.split(" ")[0]}*, seu horário no *${current.barbershop.name}* foi atualizado:\n\n🗓️ *${dateFormatted}* às *${body.startTime as string}*\n\nQualquer dúvida, entre em contato. Até lá! 💈`;
        sendWhatsAppNotification(barbershopId, current.client.phone, rescheduleMsg).catch(console.error);
      }

      return NextResponse.json({ success: true });
    }

    // ── Fluxo original: status / pagamento ──
    const updateData: Record<string, unknown> = {};
    if (status) updateData.status = status;
    if (paymentMethod) updateData.paymentMethod = paymentMethod;
    if (body.price !== undefined) updateData.price = body.price;
    if (extraPaymentMethod) updateData.extraPaymentMethod = extraPaymentMethod;

    // Check-in ("Chegou"): true marca a hora de chegada, false desfaz.
    if (typeof body.arrived === "boolean") updateData.arrivedAt = body.arrived ? new Date() : null;

    // Gorjeta: 100% do barbeiro, fora do faturamento e da base de comissão.
    if (body.tipAmount !== undefined) {
      const tip = Math.max(0, Math.round(Number(body.tipAmount) * 100) / 100);
      if (!Number.isFinite(tip)) return NextResponse.json({ error: "Gorjeta inválida" }, { status: 400 });
      updateData.tipAmount = tip;
      updateData.tipPaymentMethod = tip > 0 ? (body.tipPaymentMethod || paymentMethod || null) : null;
    }

    // Aplica desconto se informado:
    // - Para assinante: o front já envia extraPrice descontado; aqui só salvamos discountPercent
    // - Para não-assinante: aplicamos o desconto sobre o price atual do appointment
    // 0 também é gravado: tirar o desconto ao reabrir a comanda zera o que estava salvo
    if (discountPercent !== undefined && Number.isFinite(Number(discountPercent))) {
      updateData.discountPercent = Math.min(100, Math.max(0, Number(discountPercent)));
    }
    if (extraPrice !== undefined) {
      updateData.extraPrice = Number(extraPrice); // já vem descontado do front
    }

    // Busca o estado ANTERIOR e valida posse do tenant em uma única query
    const previousState = await prisma.appointment.findUnique({
      where: { id },
      select: { status: true, barbershopId: true, price: true, subscriptionId: true, clientId: true },
    });
    if (!previousState || previousState.barbershopId !== barbershopId) {
      return NextResponse.json({ error: "Agendamento não encontrado" }, { status: 404 });
    }

    // Assinatura que não está em dia (atrasada, cancelada…) e a comanda foi fechada como avulso:
    // o cliente pagou o serviço, então o atendimento deixa de ser do plano. Antes ele seguia
    // ligado à assinatura e o barbeiro recebia a cota do pote em vez da comissão do avulso.
    if (status === "DONE" && paymentMethod && paymentMethod !== "SUBSCRIPTION" && previousState.subscriptionId) {
      const linked = await prisma.subscription.findUnique({ where: { id: previousState.subscriptionId }, select: { status: true } });
      if (linked && linked.status !== "ACTIVE") updateData.subscriptionId = null;
    }

    // Hora da conclusão: o caixa do dia conta o atendimento por ela.
    if (status === "DONE" && previousState.status !== "DONE") updateData.completedAt = new Date();
    else if (status && status !== "DONE" && previousState.status === "DONE") updateData.completedAt = null;

    // Vincula assinatura retroativamente (cliente virou assinante após agendar)
    if (overrideSubscriptionId && !previousState.subscriptionId) {
      const sub = await prisma.subscription.findUnique({
        where: { id: overrideSubscriptionId },
        select: { clientId: true, barbershopId: true },
      });
      if (!sub || sub.barbershopId !== barbershopId || sub.clientId !== previousState.clientId) {
        return NextResponse.json({ error: "Assinatura inválida" }, { status: 400 });
      }
      updateData.subscriptionId = overrideSubscriptionId;
    }

    // Aplica desconto ao price para clientes não-assinantes (extraPrice já vem descontado do front para assinantes)
    if (discountPercent !== undefined && discountPercent > 0 && !previousState.subscriptionId && body.price === undefined) {
      const discountedPrice = previousState.price * (1 - Number(discountPercent) / 100);
      updateData.price = Math.round(discountedPrice * 100) / 100;
    }

    const appointment = await prisma.appointment.update({
      where: { id },
      data: updateData,
      include: {
        subscription: true,
        client: true,
        barbershop: true,
        service: { select: { name: true } },
        services: { select: { service: { select: { name: true } } } },
      },
    });

    // ── DONE: Abate uso do plano (só se não era DONE antes — previne double-click) ──
    if (status === "DONE" && previousState?.status !== "DONE" && appointment.subscriptionId) {
      const sub = await prisma.subscription.findUnique({
        where: { id: appointment.subscriptionId },
      });

      if (sub) {
        if (appointment.beneficiaryName && Array.isArray(sub.beneficiaries)) {
          const beneficiaries = sub.beneficiaries as any[];
          const bIndex = beneficiaries.findIndex(
            (b: any) => b.name.toLowerCase() === appointment.beneficiaryName?.toLowerCase()
          );
          const bEntry = beneficiaries[bIndex];
          if (bIndex !== -1 && bEntry && bEntry.uses < bEntry.maxUses) {
            await prisma.subscription.update({
              where: { id: sub.id },
              data: {
                usesThisCycle: sub.usesThisCycle + 1,
                beneficiaries: beneficiaries.map((b, i) =>
                  i === bIndex ? { ...b, uses: b.uses + 1 } : b
                ),
              },
            });
          }
        } else if (!appointment.beneficiaryName) {
          await prisma.subscription.update({
            where: { id: sub.id },
            data: { usesThisCycle: sub.usesThisCycle + 1 },
          });
        }
      }
    }

    // ── CANCELLED: Devolve uso do plano se já tinha sido DONE ──
    if (status === "CANCELLED" && previousState?.status === "DONE" && appointment.subscriptionId) {
      const sub = await prisma.subscription.findUnique({
        where: { id: appointment.subscriptionId },
      });

      if (sub) {
        if (appointment.beneficiaryName && Array.isArray(sub.beneficiaries)) {
          const beneficiaries = sub.beneficiaries as any[];
          const bIndex = beneficiaries.findIndex(
            (b: any) => b.name.toLowerCase() === appointment.beneficiaryName?.toLowerCase()
          );
          if (bIndex !== -1) {
            await prisma.subscription.update({
              where: { id: sub.id },
              data: {
                usesThisCycle: Math.max(0, sub.usesThisCycle - 1),
                beneficiaries: beneficiaries.map((b, i) =>
                  i === bIndex ? { ...b, uses: Math.max(0, b.uses - 1) } : b
                ),
              },
            });
          }
        } else if (!appointment.beneficiaryName) {
          await prisma.subscription.update({
            where: { id: sub.id },
            data: { usesThisCycle: Math.max(0, sub.usesThisCycle - 1) },
          });
        }
      }
    }

    // ── Lista de espera: cancelamento abre vaga ──
    if (status === "CANCELLED" && previousState.status !== "CANCELLED" && previousState.status !== "DONE") {
      void notifyWaitlistSlotOpened({ barbershopId, date: appointment.date, barberId: appointment.barberId, startTime: appointment.startTime });
    }

    // ── Audit: mudança de status ──
    if (status && previousState.status !== status) {
      void logAudit({
        barbershopId,
        userId:    payload.id,
        userEmail: payload.email,
        userRole:  payload.role,
        action:    "STATUS_CHANGE",
        entity:    "Appointment",
        entityId:  id,
        diff: {
          before: { status: previousState.status },
          after:  { status, paymentMethod: paymentMethod ?? undefined },
        },
        ip: getClientIp(req),
      });
    }

    // ── Automação de WhatsApp: Confirmação de Status + NPS Link ──
    if ((status === "DONE" || status === "CANCELLED") && appointment.client.phone) {
      const host = req.headers.get("host") || "iadebarbearia.com.br";
      const protocol = host.includes("localhost") ? "http" : "https";
      const appUrl = `${protocol}://${host}`;

      // Lista o que foi feito para o próprio cliente conferir — é quem sabe se fez
      // Corte + Barba ou só o Corte (os serviços contam na divisão do pool de assinaturas).
      const servicosFeitos = appointment.services.length > 0
        ? appointment.services.map((s) => s.service.name).join(" + ")
        : appointment.service?.name;
      const servicosLinha = servicosFeitos
        ? `\n\n✂️ *Serviços realizados:* ${servicosFeitos}\nAlgo não confere? É só avisar a barbearia.`
        : "";

      const defaultDoneMsg = `✅ *Atendimento Concluído!*\n\nOlá *${appointment.client.name.split(" ")[0]}*, seu atendimento no *${appointment.barbershop.name}* foi finalizado. Obrigado pela preferência! 🙏${servicosLinha}\n\n⭐ *O que achou do seu atendimento?* Avalie em 10 segundos e ganhe *+10 pontos* de fidelidade:\n🔗 ${appUrl}/avaliar/${appointment.id}`;
      const defaultCancelledMsg = `⚠️ *Agendamento Cancelado*\n\nOlá *${appointment.client.name.split(" ")[0]}*, seu agendamento para o dia ${format(new Date(appointment.date), "dd/MM")} às ${appointment.startTime} foi cancelado. Se houver dúvidas, entre em contato.`;

      const msg = status === "DONE"
        ? defaultDoneMsg
        : (appointment.barbershop.aiMensagemCancelamento || defaultCancelledMsg);

      sendWhatsAppNotification(barbershopId, appointment.client.phone, msg).catch(console.error);
    }

    return NextResponse.json({ appointment });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Erro interno";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const payload = requireAuth(req, ["OWNER", "BARBER"]);
    const barbershopId = payload.barbershopId!;
    await requireActiveSubscription(barbershopId);
    const body = await req.json();
    const { clientName, clientPhone, barberId, serviceId, serviceIds, date, startTime, force, beneficiaryName, noPlan } = body;

    // Aceita serviceIds (array multi-serviço) OU serviceId (legado, único)
    const ids: string[] = Array.isArray(serviceIds) && serviceIds.length > 0
      ? serviceIds
      : serviceId ? [serviceId] : [];

    if (!clientName || !clientPhone || !barberId || ids.length === 0 || !date || !startTime) {
      return NextResponse.json({ error: "Campos obrigatórios ausentes" }, { status: 400 });
    }

    // Dia anterior: só o dono lança atendimento com data já passada
    if (payload.role !== "OWNER" && String(date) < brTodayStr()) {
      return NextResponse.json({ error: PAST_DAY_CREATE_MESSAGE }, { status: 403 });
    }

    // Busca todos os serviços selecionados
    const services = await prisma.service.findMany({
      where: { id: { in: ids }, barbershopId, active: true },
    });

    if (services.length !== ids.length) {
      return NextResponse.json({ error: "Um ou mais serviços não encontrados" }, { status: 404 });
    }

    // Calcula preço total e duração total
    const totalPrice = services.reduce((sum, s) => sum + s.price, 0);
    const totalDuration = services.reduce((sum, s) => sum + s.duration, 0);

    // Encontra ou cria o cliente — busca direta, sem full table scan.
    // Casa variações do mesmo número (com/sem DDI 55, com/sem 9º dígito) para não
    // criar cadastro duplicado — o que faria a assinatura ficar presa em outro
    // registro e o agendamento fechar como avulso.
    const phoneDigits = onlyDigits(clientPhone);
    const clientEmail = `${phoneDigits}@cliente.iadebarbearia.com`;
    let client = await prisma.user.findFirst({ where: { phone: { in: phoneVariants(clientPhone) }, role: "CLIENT" } })
      ?? await prisma.user.findUnique({ where: { email: clientEmail } })
      ?? await prisma.user.findFirst({
          where: {
            role: "CLIENT",
            OR: [
              { email: `${phoneDigits}@cliente.barberfluxo.com` },
              { email: `${phoneDigits}@cliente.barberfluxo` },
              { email: `${phoneDigits}@cliente.barberapp` },
            ],
          },
        });

    // Cliente novo → recebe boas-vindas. A criação do usuário é ADIADA para dentro
    // da transação do agendamento (mais abaixo), evitando cliente "fantasma" caso
    // alguma validação/erro aborte o fluxo depois deste ponto (choque de horário,
    // plano vencido, barbeiro não permitido, falha transitória, etc.).
    const isNewClient = !client;

    // Calcula endTime com base na duração total de todos os serviços
    const [h, m] = startTime.split(":").map(Number);
    const endTotalMinutes = h * 60 + m + totalDuration;
    const endH = Math.floor(endTotalMinutes / 60);
    const endM = endTotalMinutes % 60;
    const endTime = `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`;

    // Calcula a data (meio-dia para evitar fuso)
    const appointmentDate = new Date(date + "T12:00:00Z");

    // Verifica se o cliente possui assinatura ativa (cliente novo nunca tem)
    let subscription = client
      ? await prisma.subscription.findFirst({
          where: { clientId: client.id, status: "ACTIVE", barbershopId },
          include: { plan: { include: { allowedBarbers: true } } },
        })
      : null;

    // Assinante que passou do limite do plano e o dono escolheu cobrar como avulso
    if (noPlan === true) subscription = null;

    // ── Sprint 1: Bloqueia se assinatura vencida ──
    if (subscription && new Date(subscription.nextBillingDate) < new Date()) {
      // Assinatura vencida — não permite uso do plano
      if (beneficiaryName && !force) {
        return NextResponse.json({
          error: "SUBSCRIPTION_OVERDUE",
          message: `A assinatura de ${client!.name} está vencida desde ${new Date(subscription.nextBillingDate).toLocaleDateString("pt-BR")}. Regularize o pagamento para usar o plano.`
        }, { status: 403 });
      }
      // Se não escolheu beneficiário, trata como cliente avulso (sem plano)
      subscription = null;
    }

    // ── Sprint 2: Bloqueia se barbeiro não permitido pelo plano ──
    if (subscription && subscription.plan.allowedBarbers.length > 0) {
      const isAllowed = subscription.plan.allowedBarbers.some((b) => b.id === barberId);
      if (!isAllowed) {
        if (beneficiaryName && !force) {
          return NextResponse.json({
            error: "BARBER_NOT_ALLOWED",
            message: `O profissional selecionado não está autorizado para realizar serviços do plano ${subscription.plan.name}.`
          }, { status: 403 });
        }
        // Se não era forçado o uso do plano, trata como cliente avulso
        subscription = null;
      }
    }

    // ── Trava de Frequência Semanal (Regra PM) ──
    if (subscription && beneficiaryName) {
      const startOfWeek = new Date();
      startOfWeek.setDate(startOfWeek.getDate() - 7); // Janela de 7 dias
      
      const recentUsage = await prisma.appointment.findFirst({
        where: {
          subscriptionId: subscription.id,
          beneficiaryName: { mode: "insensitive", equals: beneficiaryName },
          status: { notIn: ["CANCELLED"] },
          date: { gte: startOfWeek }
        }
      });

      if (recentUsage && !force) {
        return NextResponse.json({ 
          error: "WEEKLY_LIMIT", 
          message: `Este beneficiário (${beneficiaryName}) já utilizou o plano nos últimos 7 dias.` 
        }, { status: 403 });
      }
    }

    // Validação de choque de horário (a menos que seja forçado)
    if (!force) {
      const conflict = await prisma.appointment.findFirst({
        where: {
          barberId,
          date: appointmentDate,
          status: { notIn: ["CANCELLED"] },
          OR: [
            {
              startTime: { lt: endTime },
              endTime: { gt: startTime }
            }
          ]
        }
      });

      if (conflict) {
        return NextResponse.json({ error: "CONFLICT", message: "O barbeiro já possui um agendamento neste horário." }, { status: 409 });
      }

      // O mesmo cliente não pode ter dois horários sobrepostos, nem com barbeiros
      // diferentes — a checagem acima só enxerga a agenda de um profissional.
      // Aqui o barbeiro está com a pessoa na frente dele, então `force` permite
      // seguir (encaixe, dois serviços em paralelo), mas nunca por acidente.
      if (client) {
        const overlap = await findClientOverlap({
          clientId: client.id,
          barbershopId,
          date: appointmentDate,
          startTime,
          endTime,
        });
        if (overlap) {
          return NextResponse.json(
            {
              error: "CLIENT_OVERLAP",
              message: `${clientName} já tem um horário às ${overlap.startTime} com ${overlap.barberName}. Deseja agendar mesmo assim?`,
            },
            { status: 409 }
          );
        }
      }
    }

    // Cria cliente (se novo) + agendamento multi-serviço na MESMA transação.
    // Se a criação do agendamento falhar, o cliente é revertido junto — nunca fica órfão.
    const appointment = await prisma.$transaction(async (tx) => {
      if (!client) {
        client = await tx.user.create({
          data: { name: clientName, email: clientEmail, phone: phoneDigits, password: "123456", role: "CLIENT" },
        });
      }
      const appt = await tx.appointment.create({
        data: {
          source: "PANEL",
          date: appointmentDate,
          startTime,
          endTime,
          price: totalPrice,
          clientId: client!.id,
          barbershopId,
          barberId,
          serviceId: services[0].id, // Legado: primeiro serviço para retrocompatibilidade
          status: "CONFIRMED",
          subscriptionId: subscription?.id || null,
          beneficiaryName: beneficiaryName || null,
        },
      });

      // Cria registros na junction table para cada serviço
      await tx.appointmentService.createMany({
        data: services.map((s) => ({
          appointmentId: appt.id,
          serviceId: s.id,
          price: s.price,
          duration: s.duration,
        })),
      });

      return appt;
    });

    // ── Audit: criação de agendamento ──
    void logAudit({
      barbershopId,
      userId:    payload.id,
      userEmail: payload.email,
      userRole:  payload.role,
      action:    "CREATE",
      entity:    "Appointment",
      entityId:  appointment.id,
      diff: { after: { clientName, barberId, serviceIds: ids, date, startTime, price: totalPrice } },
      ip: getClientIp(req),
    });

    // ── Automação de WhatsApp: mensagem ao cliente ──
    // Escolhe entre boas-vindas (cliente novo), atendimento iniciado (walk-in agora)
    // e reserva (agendamento futuro). Brasil = UTC-3 (padrão São Paulo, sem horário de verão).
    const [shopInfo, barberInfo] = await Promise.all([
      prisma.barbershop.findUnique({ where: { id: barbershopId }, select: { name: true, aiMensagemConfirmacaoAgendamento: true } }),
      prisma.barber.findUnique({ where: { id: barberId }, include: { user: { select: { name: true } } } }),
    ]);
    const shopName = shopInfo?.name ?? "";
    const firstName = clientName.split(" ")[0];
    const servicesStr = services.map(s => s.name).join(" + ");
    // Início do atendimento como instante (fuso BR). Até 5 min de folga = "agora" (walk-in).
    const startInstant = new Date(`${date}T${startTime}:00-03:00`);
    const isNow = startInstant.getTime() <= Date.now() + 5 * 60_000;

    const defaultConfirmMsg = `📅 *Agendamento Confirmado!*\n\nOlá *${firstName}*, seu horário no *${shopName}* está reservado:\n\n🗓️ *${format(appointmentDate, "dd 'de' MMMM", { locale: ptBR })}*\n⏰ Às *${startTime}*\n👤 Barbeiro: *${barberInfo?.user.name}*\n🛠️ Serviços: ${servicesStr}\n\nEsperamos você! 💈`;

    const parts: string[] = [];
    if (isNewClient) parts.push(welcomeMessage(shopName, clientName));
    if (isNow) {
      // Walk-in em andamento
      parts.push(
        isNewClient
          ? `✂️ Seu atendimento já está começando. Bom corte!`
          : `✂️ Olá *${firstName}*, seu atendimento no *${shopName}* está começando. Bom corte! 💈`
      );
    } else if (isNewClient) {
      // Cliente novo + agendamento futuro: reserva enxuta (a saudação já veio no boas-vindas)
      parts.push(`📅 Seu horário está reservado para *${format(appointmentDate, "dd 'de' MMMM", { locale: ptBR })}* às *${startTime}* com *${barberInfo?.user.name}*. Esperamos você!`);
    } else {
      // Cliente existente + futuro: mantém o template atual (custom ou padrão)
      parts.push(shopInfo?.aiMensagemConfirmacaoAgendamento || defaultConfirmMsg);
    }
    // "Enviar confirmação pelo WhatsApp" desmarcado no painel → não manda (padrão: manda).
    if (body.notifyClient !== false) {
      sendWhatsAppNotification(barbershopId, clientPhone, parts.join("\n\n")).catch(console.error);
    }

    // ── Automação de WhatsApp: aviso ao barbeiro (não notifica se o criador for o próprio barbeiro) ──
    void notifyBarberNewAppointment({
      barbershopId,
      barberId,
      clientName,
      dateLabel: format(appointmentDate, "dd/MM/yyyy", { locale: ptBR }),
      startTime,
      servicesLabel: servicesStr,
      createdByUserId: payload.id,
    });

    // Quem estava na lista de espera desse dia e foi encaixado sai da fila.
    void markWaitlistBooked({ barbershopId, phone: clientPhone, date });

    return NextResponse.json({ appointment }, { status: 201 });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Erro interno";
    const status = msg === "UNAUTHORIZED" ? 401 : msg === "FORBIDDEN" ? 403 : msg === "SUBSCRIPTION_REQUIRED" ? 402 : 500;
    const error = msg === "SUBSCRIPTION_REQUIRED" ? "Seu plano não está ativo. Assine para usar esta funcionalidade." : msg;
    return NextResponse.json({ error }, { status });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const payload = requireAuth(req, ["OWNER", "BARBER"]);
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id) return NextResponse.json({ error: "ID ausente" }, { status: 400 });

    const appt = await prisma.appointment.findUnique({
      where: { id },
      include: { subscription: true }
    });

    if (!appt || appt.barbershopId !== payload.barbershopId!) {
      return NextResponse.json({ error: "Agendamento não encontrado" }, { status: 404 });
    }

    // Dia anterior e falta registrada: só o dono exclui
    // (sem isto, apagar o agendamento seria a porta dos fundos para sumir com a falta)
    if (payload.role !== "OWNER") {
      if (isPastDay(appt.date)) {
        return NextResponse.json({ error: PAST_DAY_EDIT_MESSAGE }, { status: 403 });
      }
      if (appt.status === "NO_SHOW") {
        return NextResponse.json({ error: NO_SHOW_LOCK_MESSAGE }, { status: 403 });
      }
    }

    // Se o agendamento estava CONCLUÍDO e usava plano, devolve o uso ao excluir
    if (appt.status === "DONE" && appt.subscriptionId && appt.beneficiaryName) {
      const sub = await prisma.subscription.findUnique({
        where: { id: appt.subscriptionId },
      });

      if (sub && Array.isArray(sub.beneficiaries)) {
        const updatedBeneficiaries = (sub.beneficiaries as any[]).map((b: any) =>
          b.name.toLowerCase() === appt.beneficiaryName?.toLowerCase() 
            ? { ...b, uses: Math.max(0, b.uses - 1) } 
            : b
        );
        
        await prisma.subscription.update({
          where: { id: sub.id },
          data: {
            usesThisCycle: Math.max(0, sub.usesThisCycle - 1),
            beneficiaries: updatedBeneficiaries,
          },
        });
      }
    }

    // Exclui serviços vinculados primeiro (caso não tenha cascade no prisma)
    // Embora tenhamos visto cascade no schema, vamos ser defensivos.
    await prisma.appointmentService.deleteMany({
      where: { appointmentId: id }
    });

    await prisma.appointment.delete({
      where: { id },
    });

    // Excluir um horário que ainda ia acontecer também abre vaga para a lista de espera.
    if (appt.status === "CONFIRMED" || appt.status === "PENDING") {
      void notifyWaitlistSlotOpened({ barbershopId: appt.barbershopId, date: appt.date, barberId: appt.barberId, startTime: appt.startTime });
    }

    // ── Audit: exclusão de agendamento ──
    void logAudit({
      barbershopId: payload.barbershopId!,
      userId:    payload.id,
      userEmail: payload.email,
      userRole:  payload.role,
      action:    "DELETE",
      entity:    "Appointment",
      entityId:  id,
      diff: {
        before: {
          clientId:  appt.clientId,
          date:      appt.date,
          startTime: appt.startTime,
          status:    appt.status,
        },
      },
      ip: getClientIp(req),
    });

    return NextResponse.json({ success: true });
  } catch (e: unknown) {
    console.error("Erro ao excluir agendamento:", e);
    const msg = e instanceof Error ? e.message : "Erro interno";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
