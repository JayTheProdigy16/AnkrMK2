/**
 * Tool calls for engines without a native tool-call parser (ported from Athena's fallback). The
 * tools are described in the system prompt in the Hermes/Qwen format, the model writes
 * <tool_call>{"name": …, "arguments": …}</tool_call> blocks in its text, and those blocks are parsed
 * back into tool-call deltas. The splitter also runs in native mode, because some servers accept
 * `tools` but have no parser and pass the blocks through as plain text.
 */
import type { Turn } from './types.ts';

const OPEN = '<tool_call>';
const CLOSE = '</tool_call>';
/** Parsed calls get indices from here, so they never collide with native tool-call deltas. */
const INDEX_BASE = 1000;

export type ToolDelta = { index: number; id: string; name: string; args: string };

/** Rewrite an OpenAI conversation with tools into plain messages for a model without a parser. */
export function toPromptMessages(messages: Turn[], tools: unknown[]): { role: string; content: string }[] {
  const sigs = tools.map((t: any) => JSON.stringify(t.function ?? t)).join('\n');
  const toolBlock = `# Tools

You may call one or more functions to assist with the user query.

You are provided with function signatures within <tools></tools> XML tags:
<tools>
${sigs}
</tools>

For each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:
<tool_call>
{"name": <function-name>, "arguments": <args-json-object>}
</tool_call>`;
  const out: { role: string; content: string }[] = [];
  const hasSystem = messages[0]?.role === 'system';
  out.push({ role: 'system', content: hasSystem ? `${messages[0].content}\n\n${toolBlock}` : toolBlock });
  for (const m of hasSystem ? messages.slice(1) : messages) {
    if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c) => {
        let args: unknown;
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { args = c.function.arguments; }
        return `${OPEN}\n${JSON.stringify({ name: c.function.name, arguments: args })}\n${CLOSE}`;
      });
      out.push({ role: 'assistant', content: [m.content, ...calls].filter(Boolean).join('\n') });
    } else if (m.role === 'tool') {
      const block = `<tool_response>\n${m.content}\n</tool_response>`;
      const prev = out[out.length - 1];
      // Consecutive results go in one user turn, as the Qwen template does.
      if (prev?.role === 'user' && prev.content.startsWith('<tool_response>')) prev.content += `\n${block}`;
      else out.push({ role: 'user', content: block });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

/**
 * Block markers. Qwen-family models write `<tool_call>` + JSON, or the Qwen-Coder XML form
 * `<function=name><parameter=key>value</parameter></function>`. `<tool_call>` is a special token in
 * their tokenizers, so servers that skip special tokens drop it and only `<function=…>` arrives.
 */
const MARKERS = [
  { open: OPEN, close: CLOSE, keep: false },
  { open: '<function=', close: '</function>', keep: true },
];
/** A stray closer left behind when only the opener was stripped. */
const STRAY = [CLOSE];

/**
 * Splits streamed text into plain text and tool-call blocks. Holds back a tail that might be the
 * start of a marker, so a marker split across chunks is still recognised.
 */
export class TagSplitter {
  private buf = '';
  private inside: (typeof MARKERS)[number] | null = null;
  private n = 0;
  found = false;

  push(chunk: string): { text: string; tools: ToolDelta[] } {
    this.buf += chunk;
    let text = '';
    const tools: ToolDelta[] = [];
    for (;;) {
      if (this.inside) {
        const m = this.inside;
        const end = this.buf.indexOf(m.close);
        if (end < 0) break;
        const body = (m.keep ? m.open : '') + this.buf.slice(0, end + (m.keep ? m.close.length : 0));
        const t = this.parse(body);
        if (t) tools.push(t);
        else text += (m.keep ? '' : m.open) + body + (m.keep ? '' : m.close);
        this.buf = this.buf.slice(end + m.close.length);
        this.inside = null;
        continue;
      }
      const lt = this.buf.indexOf('<');
      if (lt < 0) { text += this.buf; this.buf = ''; break; }
      text += this.buf.slice(0, lt);
      this.buf = this.buf.slice(lt);
      const m = MARKERS.find((x) => this.buf.startsWith(x.open));
      if (m) { this.buf = this.buf.slice(m.open.length); this.inside = m; continue; }
      const stray = STRAY.find((x) => this.buf.startsWith(x));
      if (stray && this.found) { this.buf = this.buf.slice(stray.length); continue; }
      // Could still become a marker once more text arrives: wait.
      if ([...MARKERS.map((x) => x.open), ...STRAY].some((x) => x.startsWith(this.buf))) break;
      text += '<';
      this.buf = this.buf.slice(1);
    }
    return { text, tools };
  }

  /** End of stream: an unterminated block is still parsed if it holds a complete call. */
  flush(): { text: string; tools: ToolDelta[] } {
    const rest = this.buf;
    this.buf = '';
    const m = this.inside;
    if (!m) return { text: rest, tools: [] };
    this.inside = null;
    const body = (m.keep ? m.open : '') + rest;
    const t = this.parse(body);
    return t ? { text: '', tools: [t] } : { text: (m.keep ? '' : m.open) + body, tools: [] };
  }

  private parse(body: string): ToolDelta | null {
    const call = parseToolBlock(body);
    if (!call) return null;
    this.found = true;
    const index = INDEX_BASE + this.n++;
    return { index, id: `ptc_${Date.now().toString(36)}_${index}`, ...call };
  }
}

/** One tool-call block, JSON or Qwen-Coder XML, to { name, args (JSON text) }. */
export function parseToolBlock(block: string): { name: string; args: string } | null {
  const s = block.trim();
  try {
    const j = JSON.parse(s);
    if (typeof j?.name === 'string') {
      const a = j.arguments ?? j.parameters ?? {};
      return { name: j.name, args: typeof a === 'string' ? a : JSON.stringify(a) };
    }
  } catch { /* not JSON */ }
  const fm = s.match(/<function=([^>\s]+)>([\s\S]*?)(?:<\/function>|$)/);
  if (!fm) return null;
  const args: Record<string, unknown> = {};
  for (const pm of fm[2].matchAll(/<parameter=([^>\s]+)>\n?([\s\S]*?)\n?<\/parameter>/g)) {
    let v: unknown = pm[2];
    const t = pm[2].trim();
    // Values arrive as text: restore booleans, numbers and JSON structures.
    if (/^(true|false|-?\d+(\.\d+)?)$/.test(t) || /^[[{]/.test(t)) { try { v = JSON.parse(t); } catch { /* keep string */ } }
    args[pm[1]] = v;
  }
  return { name: fm[1], args: JSON.stringify(args) };
}

/** A 400 that says the server can't take `tools` / `tool_choice`. */
export const rejectsTools = (status: number, body: string) =>
  status === 400 && /tool|function/i.test(body) && !/context|too long|too many tokens/i.test(body);
