import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import cors from "@fastify/cors";
import { ZodError, type ZodTypeAny, type z } from "zod";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "../../..");

export function seedDir(): string {
  return process.env.SEED_DIR ?? path.join(REPO_ROOT, "data/seed");
}

export function loadSeedJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(seedDir(), file), "utf8")) as T;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found`);

export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  return schema.parse(value);
}

export interface ServiceOptions {
  name: string;
  logger?: FastifyServerOptions["logger"];
  health?: () => Record<string, unknown>;
}

export function createService(opts: ServiceOptions): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? (process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false),
  });
  app.register(cors, { origin: true });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "invalid_request", message: "validation failed", details: err.issues });
    }
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.status(status).send({ error: status >= 500 ? "internal_error" : "bad_request", message: (err as Error).message });
  });
  const health = () => ({ status: "ok", service: opts.name, ...(opts.health?.() ?? {}) });
  app.get("/v1/health", async () => health());
  app.get("/v1/healthz", async () => health());
  return app;
}

export async function listen(app: FastifyInstance, defaultPort: number): Promise<string> {
  const port = Number(process.env.PORT ?? defaultPort);
  const host = process.env.HOST ?? "0.0.0.0";
  const addr = await app.listen({ port, host });
  // eslint-disable-next-line no-console
  console.log(`listening ${addr}`);
  return addr;
}

export function envUrl(key: string, fallback: string): string {
  return (process.env[key] ?? fallback).replace(/\/$/, "");
}
