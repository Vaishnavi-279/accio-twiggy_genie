import OpenAI from "openai";
import { config } from "../config.ts";
import { AppError } from "../errors.ts";

export type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ToolDef = OpenAI.Chat.Completions.ChatCompletionTool;
export interface Usage { calls: number; input: number; output: number }
export interface LlmReply { text: string; toolCalls: { id: string; name: string; args: string }[]; message: Msg; usage: Usage; model: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let client: OpenAI | undefined;

/** One streamed model call. Retries when rate limited, then falls back to the next model in LLM_MODEL. */
export async function callLlm(messages: Msg[], tools: ToolDef[], onText: (delta: string) => void): Promise<LlmReply> {
  if (!config.llm.apiKey) throw new AppError("LLM_NOT_CONFIGURED", "Genie needs LLM_API_KEY. The MCP server works without it.", 503);
  client ??= new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseURL, maxRetries: 0, timeout: 60_000 });
  let last: unknown;
  for (const model of config.llm.models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let started = false;
      try {
        return await once(client, model, messages, tools, (d) => { started = true; onText(d); });
      } catch (e) {
        last = e;
        const status = (e as { status?: number }).status;
        const temporary = status === 429 || status === undefined || status >= 500;
        if (started || (status === 401 || status === 403)) throw wrap(e);
        if (!temporary) break; // for example 404: this model name is not available, try the next one
        const text = String((e as Error).message);
        if (/per ?day|daily/i.test(text)) break; // waiting will not help
        const hint = Number(text.match(/retry in ([\d.]+)s/i)?.[1] ?? 0);
        await sleep(Math.min(hint ? hint * 1000 + 500 : 1500 * 2 ** attempt, 30_000));
      }
    }
  }
  throw wrap(last);
}
function wrap(e: unknown) {
  console.error("LLM error:", (e as Error)?.message);
  return new AppError("LLM_FAILED", "Genie's AI model is busy or unavailable. Please try again in a minute.", 502);
}

async function once(c: OpenAI, model: string, messages: Msg[], tools: ToolDef[], onText: (d: string) => void): Promise<LlmReply> {
  const stream = await c.chat.completions.create({
    model, messages, stream: true, stream_options: { include_usage: true }, temperature: 0.2, ...(tools.length ? { tools } : {}),
  });
  let text = "";
  const calls: any[] = [];
  const usage: Usage = { calls: 1, input: 0, output: 0 };
  for await (const chunk of stream) {
    if (chunk.usage) { usage.input = chunk.usage.prompt_tokens; usage.output = chunk.usage.completion_tokens; }
    const d = chunk.choices[0]?.delta;
    if (!d) continue;
    if (d.content) { text += d.content; onText(d.content); }
    for (const tc of d.tool_calls ?? []) {
      // A tool call arrives in pieces: the name first, then its JSON arguments bit by bit.
      let cur = tc.id && !calls.some((x) => x.id === tc.id) ? undefined : calls[tc.index ?? calls.length - 1] ?? calls.at(-1);
      if (!cur) { cur = { id: tc.id || `call_${Date.now()}_${calls.length}`, type: "function", function: { name: "", arguments: "" } }; calls.push(cur); }
      if (tc.function?.name) cur.function.name = tc.function.name;
      cur.function.arguments += tc.function?.arguments ?? "";
      // Gemini attaches a "thought signature" that must be sent back with the call.
      if ((tc as any).extra_content) cur.extra_content = (tc as any).extra_content;
    }
  }
  return {
    text, usage, model,
    toolCalls: calls.map((x) => ({ id: x.id, name: x.function.name, args: x.function.arguments || "{}" })),
    message: { role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) } as Msg,
  };
}
