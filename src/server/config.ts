import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");
const env = process.env;

export interface LlmOption { model: string; apiKey: string; baseURL: string }
/** The main model, then the backups, in the order they are tried. A backup without a key is skipped. */
function llmOptions(): LlmOption[] {
  const google = "https://generativelanguage.googleapis.com/v1beta/openai/";
  const read = (prefix: string, model: string, baseURL: string) => {
    const apiKey = env[`${prefix}_API_KEY`] ?? "";
    const models = (env[`${prefix}_MODEL`] || model).split(",").map((s) => s.trim()).filter(Boolean);
    return apiKey ? models.map((m) => ({ model: m, apiKey, baseURL: env[`${prefix}_BASE_URL`] || baseURL })) : [];
  };
  return [
    ...read("LLM", "gemini-3.5-flash-lite", google),
    ...read("LLM_BACKUP1", "gemini-3.1-flash-lite", google),
    ...read("LLM_BACKUP2", "nvidia/nemotron-3.5-lightning:free,z-ai/glm-5.3:free", "https://openrouter.ai/api/v1"),
  ];
}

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
    options: llmOptions(),
    /** If a model has sent nothing for this long, the next one is tried. */
    timeoutMs: Number(env.LLM_TIMEOUT_SECONDS || 12) * 1000,
  },
};
