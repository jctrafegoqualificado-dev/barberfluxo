import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const {
  mockAppointmentFindUnique,
  mockAppointmentFindFirst,
  mockAppointmentFindMany,
  mockAppointmentUpdate,
  mockAppointmentDelete,
  mockApptServiceDeleteMany,
  mockRequireAuth,
} = vi.hoisted(() => ({
  mockAppointmentFindUnique: vi.fn(),
  mockAppointmentFindFirst: vi.fn(),
  mockAppointmentFindMany: vi.fn(),
  mockAppointmentUpdate: vi.fn(),
  mockAppointmentDelete: vi.fn(),
  mockApptServiceDeleteMany: vi.fn(),
  mockRequireAuth: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    appointment: {
      findUnique: mockAppointmentFindUnique,
      findFirst: mockAppointmentFindFirst,
      findMany: mockAppointmentFindMany,
      update: mockAppointmentUpdate,
      delete: mockAppointmentDelete,
    },
    appointmentService: { deleteMany: mockApptServiceDeleteMany },
  },
}));

vi.mock("@/lib/auth", () => ({
  requireAuth: mockRequireAuth,
  requireActiveSubscription: vi.fn(),
}));

vi.mock("@/lib/audit", () => ({
  logAudit: vi.fn(),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/notifications", () => ({
  sendWhatsAppNotification: vi.fn().mockResolvedValue({ success: true }),
  notifyBarberNewAppointment: vi.fn(),
  notifyBarberAppointmentMoved: vi.fn(),
  welcomeMessage: vi.fn(),
}));

vi.mock("@/lib/phone", () => ({
  onlyDigits: (s: string) => s.replace(/\D/g, ""),
  phoneVariants: (s: string) => [s],
}));

import { PATCH, DELETE } from "@/app/api/barbershop/appointments/route";

const SHOP_ID = "shop_1";
// Quarta, 16/09/2026, 14:18 em Brasília
const NOW = new Date("2026-09-16T17:18:00.000Z");
const TODAY = new Date("2026-09-16T12:00:00.000Z");
const YESTERDAY = new Date("2026-09-15T12:00:00.000Z");

function patchRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/barbershop/appointments", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function deleteRequest(id: string) {
  return new NextRequest(`http://localhost/api/barbershop/appointments?id=${id}`, { method: "DELETE" });
}

function asBarber() {
  mockRequireAuth.mockReturnValue({ id: "u_barbeiro", email: "diego@x.com", role: "BARBER", barbershopId: SHOP_ID });
}

function asOwner() {
  mockRequireAuth.mockReturnValue({ id: "u_dono", email: "dono@x.com", role: "OWNER", barbershopId: SHOP_ID });
}

describe("travas da agenda — dia anterior e falta registrada", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockApptServiceDeleteMany.mockResolvedValue({ count: 0 });
    mockAppointmentDelete.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("PATCH", () => {
    it("barra o profissional em atendimento de ontem", async () => {
      asBarber();
      mockAppointmentFindFirst.mockResolvedValue({ date: YESTERDAY, status: "CONFIRMED" });

      const res = await PATCH(patchRequest({ id: "appt_1", status: "DONE" }));
      const body = await res.json();

      expect(res.status).toBe(403);
      expect(body.error).toMatch(/dia anterior/i);
      expect(mockAppointmentUpdate).not.toHaveBeenCalled();
    });

    it("barra o profissional ao tentar reabrir uma falta, mesmo sendo de hoje", async () => {
      asBarber();
      mockAppointmentFindFirst.mockResolvedValue({ date: TODAY, status: "NO_SHOW" });

      const res = await PATCH(patchRequest({ id: "appt_1", status: "CONFIRMED" }));
      const body = await res.json();

      expect(res.status).toBe(403);
      expect(body.error).toMatch(/falta/i);
      expect(mockAppointmentUpdate).not.toHaveBeenCalled();
    });

    it("não barra o profissional em atendimento de hoje ainda em aberto", async () => {
      asBarber();
      mockAppointmentFindFirst.mockResolvedValue({ date: TODAY, status: "CONFIRMED" });
      mockAppointmentFindUnique.mockResolvedValue(null); // para no passo seguinte, já fora da trava

      const res = await PATCH(patchRequest({ id: "appt_1", status: "DONE" }));

      expect(res.status).not.toBe(403);
    });

    it("não barra o dono: nem consulta a trava", async () => {
      asOwner();
      mockAppointmentFindUnique.mockResolvedValue(null);

      const res = await PATCH(patchRequest({ id: "appt_1", status: "CONFIRMED" }));

      expect(res.status).not.toBe(403);
      expect(mockAppointmentFindFirst).not.toHaveBeenCalled();
    });
  });

  describe("DELETE", () => {
    it("barra o profissional ao tentar apagar uma falta", async () => {
      asBarber();
      mockAppointmentFindUnique.mockResolvedValue({
        id: "appt_1", barbershopId: SHOP_ID, date: TODAY, status: "NO_SHOW", subscriptionId: null, subscription: null,
      });

      const res = await DELETE(deleteRequest("appt_1"));
      const body = await res.json();

      expect(res.status).toBe(403);
      expect(body.error).toMatch(/falta/i);
      expect(mockAppointmentDelete).not.toHaveBeenCalled();
    });

    it("barra o profissional ao tentar apagar atendimento de ontem", async () => {
      asBarber();
      mockAppointmentFindUnique.mockResolvedValue({
        id: "appt_1", barbershopId: SHOP_ID, date: YESTERDAY, status: "CONFIRMED", subscriptionId: null, subscription: null,
      });

      const res = await DELETE(deleteRequest("appt_1"));

      expect(res.status).toBe(403);
      expect(mockAppointmentDelete).not.toHaveBeenCalled();
    });

    it("deixa o dono apagar a falta", async () => {
      asOwner();
      mockAppointmentFindUnique.mockResolvedValue({
        id: "appt_1", barbershopId: SHOP_ID, date: TODAY, status: "NO_SHOW", subscriptionId: null, subscription: null,
      });

      const res = await DELETE(deleteRequest("appt_1"));

      expect(res.status).toBe(200);
      expect(mockAppointmentDelete).toHaveBeenCalledWith({ where: { id: "appt_1" } });
    });
  });
});
