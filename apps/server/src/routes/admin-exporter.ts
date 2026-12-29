import type { FastifyInstance } from "fastify";
import type { ExporterService } from "../exporter/service.js";

export interface AdminExporterRouteDeps {
  exporter: ExporterService;
}

export function adminExporterRoutes(deps: AdminExporterRouteDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get("/api/admin/exporter", { preHandler: app.requireAdmin }, async (_request, reply) => {
      return reply.send(deps.exporter.snapshot());
    });

    app.post("/api/admin/exporter/check", { preHandler: app.requireAdmin }, async (_request, reply) => {
      const status = await deps.exporter.recheck();
      return reply.send(status);
    });
  };
}
