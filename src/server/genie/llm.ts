import OpenAI from "openai";
import { config, type LlmOption } from "../config.ts";
import { AppError } from "../errors.ts";

export type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ToolDef = OpenAI.Chat.Completions.ChatCompletionTool;
export interface Usage { calls: number; input: number; output: number }
export interface LlmReply { text: string; toolCalls: { id: string; name: string; args: string }[]; message: Msg; usage: Usage; model: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clients = new Map<LlmOption, OpenAI>();
/** Options that just failed are left alone until this time, so the next message does not wait for them again. */
const restUntil = new Map<LlmOption, number>();
const ROUNDS = 2;

/** One streamed model call. If a model is out of quota, slow or down, the next one in config.llm.options takes over. */
export async function callLlm(messages: Msg[], tools: ToolDef[], onText: (delta: string) => void): Promise<LlmReply> {
  const { options, timeoutMs } = config.llm;
  if (!options.length) throw new AppError("LLM_NOT_CONFIGURED", "Genie needs LLM_API_KEY. The MCP server works without it.", 503);
  let last: unknown;
  for (let round = 0; round < ROUNDS; round++) {
    const patience = round === 0 ? timeoutMs : timeoutMs * 2.5; // switch fast first; if all were slow, a late answer beats none
    const rested = options.filter((o) => (restUntil.get(o) ?? 0) <= Date.now());
    for (const option of rested.length ? rested : options) {
      let started = false;
      try {
        const reply = await once(option, patience, messages, tools, (d) => { started = true; onText(d); });
        restUntil.delete(option);
        return reply;
      } catch (e) {
        last = e;
        const seconds = restSeconds(e);
        restUntil.set(option, Date.now() + seconds * 1000);
        console.error(`LLM ${option.model} failed, resting it for ${seconds}s: ${String((e as Error)?.message).slice(0, 200)}`);
        if (started) throw wrap(e); // the user has already seen part of this answer
      }
    }
    if (round + 1 < ROUNDS) await sleep(2000);
  }
  throw wrap(last);
}

function restSeconds(e: unknown): number {
  const status = (e as { status?: number }).status, text = String((e as Error)?.message);
  if (status === 401 || status === 403 || status === 404) return 600; // wrong key or model name
  if (status === 429) {
    if (/per ?day|daily|\bRPD\b|\bTPD\b/i.test(text)) return 1800;
    const m = text.match(/(?:retry|try again) in (?:(\d+)m)?([\d.]+)s/i);
    return m ? Math.ceil(Number(m[1] ?? 0) * 60 + Number(m[2])) + 1 : 60;
  }
  if (status === 400 || status === 413) return 0; // about this request only
  return 30;
}
function wrap(e: unknown) {
  console.error("LLM error:", (e as Error)?.message);
  return new AppError("LLM_FAILED", "Genie's AI model is busy or unavailable. Please try again in a minute.", 502);
}

const isGoogle = (o: LlmOption) => o.baseURL.includes("googleapis.com");
/**
 * A chat can move between providers. Gemini needs a "thought signature" on every tool call and accepts this
 * placeholder for calls that another model made. Other providers do not know the field, so it is removed for them.
 */
export function adaptMessages(messages: Msg[], google: boolean): Msg[] {
  return messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls) return m;
    const tool_calls = m.tool_calls.map((call: any, i) => {
      const { extra_content, ...plain } = call;
      if (!google) return plain;
      return extra_content || i > 0 ? call : { ...plain, extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } };
    });
    return { ...m, tool_calls } as Msg;
  });
}

async function once(o: LlmOption, timeoutMs: number, messages: Msg[], tools: ToolDef[], onText: (d: string) => void): Promise<LlmReply> {
  let client = clients.get(o);
  if (!client) clients.set(o, client = new OpenAI({ apiKey: o.apiKey, baseURL: o.baseURL, maxRetries: 0 }));
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  // Restarted by every piece of the answer, so a long answer is fine but a stalled one is not.
  const waitForMore = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), timeoutMs); };
  waitForMore();
  try {
    return await stream(client, o, stop.signal, waitForMore, messages, tools, onText);
  } catch (e) {
    throw stop.signal.aborted ? new Error(`nothing received for ${timeoutMs / 1000}s`) : e;
  } finally { clearTimeout(timer); }
}

async function stream(c: OpenAI, o: LlmOption, signal: AbortSignal, onChunk: () => void, messages: Msg[], tools: ToolDef[], onText: (d: string) => void): Promise<LlmReply> {
  const model = o.model;
  const chunks = await c.chat.completions.create({
    model, messages: adaptMessages(messages, isGoogle(o)), stream: true, stream_options: { include_usage: true }, temperature: 0.2, ...(tools.length ? { tools } : {}),
  }, { signal });
  let text = "";
  const calls: any[] = [];
  const usage: Usage = { calls: 1, input: 0, output: 0 };
  for await (const chunk of chunks) {
    onChunk();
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
  signal.throwIfAborted(); // the library ends the loop quietly when a stream is aborted
  return {
    text, usage, model,
    toolCalls: calls.map((x) => ({ id: x.id, name: x.function.name, args: x.function.arguments || "{}" })),
    message: { role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) } as Msg,
  };
}
