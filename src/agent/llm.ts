/** Minimal streaming client for any OpenAI-compatible endpoint (Gemini, Groq, OpenRouter). */
export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: unknown };
export type Message =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type ToolSpec = { type: 'function'; function: { name: string; description?: string; parameters: unknown } };
export type Completion = { content: string; tool_calls: ToolCall[]; input_tokens: number; output_tokens: number };
export type Llm = (messages: Message[], tools: ToolSpec[], onText: (t: string) => void) => Promise<Completion>;

export function openAiCompatible(): Llm {
  const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL } = process.env;
  if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) throw new Error('Set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL (see .env.example)');
  return async (messages, tools, onText) => {
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', signal: AbortSignal.timeout(60_000),
        headers: { authorization: `Bearer ${LLM_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: LLM_MODEL, messages, tools, temperature: 0.2, stream: true, stream_options: { include_usage: true } }),
      });
      if (![429, 500, 502, 503].includes(res.status) || attempt >= 4) break;
      const wait = Number(res.headers.get('retry-after') ?? 2 ** (attempt + 1));
      if (wait > 90) break; // a daily quota: waiting here would only hang the chat
      await new Promise(r => setTimeout(r, 1000 * wait));
    }
    if (!res.ok || !res.body) throw new Error(`LLM request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const out: Completion = { content: '', tool_calls: [], input_tokens: 0, output_tokens: 0 };
    const byIndex = new Map<number, ToolCall>();
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body as any) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
        const data = JSON.parse(line.slice(5));
        if (data.usage) { out.input_tokens = data.usage.prompt_tokens ?? 0; out.output_tokens = data.usage.completion_tokens ?? 0; }
        const delta = data.choices?.[0]?.delta;
        if (delta?.content) { out.content += delta.content; onText(delta.content); }
        for (const t of delta?.tool_calls ?? []) {
          const i = t.index ?? byIndex.size;
          const call: ToolCall = byIndex.get(i) ?? { id: t.id ?? `call_${i}`, type: 'function' as const, function: { name: '', arguments: '' } };
          if (t.function?.name) call.function.name = t.function.name;
          call.function.arguments += t.function?.arguments ?? '';
          if (t.extra_content) call.extra_content = t.extra_content; // Gemini thought signatures
          byIndex.set(i, call);
        }
      }
    }
    out.tool_calls = [...byIndex.values()];
    return out;
  };
}