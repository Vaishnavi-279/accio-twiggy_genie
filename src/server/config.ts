import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");
const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3000),
  databaseUrl: env.DATABASE_URL || "",
  pgliteDir: env.PGLITE_DIR ?? "./.pgdata",
  stageSeconds: Number(env.STAGE_SECONDS ?? 45),
  enforceOpenHours: env.ENFORCE_OPEN_HOURS === "true",
  confirmationTtlMinutes: 10,
  /** Orders above this need a second, separate confirmation (M5). */
  highValueLimit: 2000,
  secureCookies: env.NODE_ENV === "production",
  llm: {
    apiKey: env.LLM_API_KEY ?? "",
    baseURL: env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai/",
    models: (env.LLM_MODEL || "gemini-3.5-flash-lite").split(",").map((s) => s.trim()).filter(Boolean),
  },
};
