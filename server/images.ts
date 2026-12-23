/**
 * Pictures in tool results (window screenshots from the desktop tool). Results stay strings
 * everywhere (history, checkpoints, compaction, the UI): a picture is a short marker in the text,
 * and the picture itself is held here, in memory. Only when a request goes to an engine are
 * markers turned into image parts, and only for the most recent few pictures: older ones (and any
 * from before a restart) become a line of text, so the context does not fill with stale screens.
 */
import type { Turn } from './types.ts';

const MARK = /⟦image:([a-z0-9]+)⟧/g;
/** A window's controls in a desktop view: only the newest few views keep them on the wire. */
const TREE = /⟦tree⟧([\s\S]*?)⟦\/tree⟧/g;
export const treeSection = (s: string) => `⟦tree⟧${s}⟦/tree⟧`;
const KEEP = 48;
const store = new Map<string, { mime: string; data: string }>();
let seq = 0;

/** Hold a picture and return the marker that stands for it in a tool result. */
export function putImage(mime: string, data: string): string {
  const id = `${Date.now().toString(36)}${(++seq).toString(36)}`;
  store.set(id, { mime, data });
  while (store.size > KEEP) store.delete(store.keys().next().value!);
  return `⟦image:${id}⟧`;
}

export const hasImages = (s: string) => s.includes('⟦image:');

/** Result text with its markers replaced by `with` (for the UI, logs and text-only engines). */
export const withoutImages = (s: string, said = '[screenshot]') => s.replace(MARK, said).replace(TREE, '$1');

/**
 * Messages for the wire: the newest `recent` pictures in tool results become image parts of
 * those results (OpenAI content parts); the rest become text. `vision` false: all become text.
 * Messages without markers are passed through as they are (the same objects).
 */
export function wireImages<T extends Turn | Record<string, any>>(messages: T[], vision: boolean, recent = 2): T[] {
  if (!messages.some((m) => typeof m.content === 'string' && (hasImages(m.content) || m.content.includes('⟦tree⟧')))) return messages;
  let left = vision ? recent : 0;
  let trees = recent;
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    if (typeof (out[i] as any).content === 'string' && (out[i] as any).content.includes('⟦tree⟧')) {
      const keep = trees-- > 0;
      out[i] = { ...(out[i] as any), content: (out[i] as any).content.replace(TREE, (_: string, body: string) => keep ? body : '(controls from this earlier view omitted: they are out of date)') };
    }
    const m = out[i] as any;
    if (typeof m.content !== 'string' || !hasImages(m.content)) continue;
    const parts: any[] = [];
    let last = 0;
    for (const hit of m.content.matchAll(MARK)) {
      const before = m.content.slice(last, hit.index);
      if (before.trim()) parts.push({ type: 'text', text: before });
      last = hit.index! + hit[0].length;
      const img = store.get(hit[1]);
      if (img && left > 0 && m.role === 'tool') {
        left--;
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } });
      } else {
        parts.push({ type: 'text', text: !vision ? '[screenshot not shown: this engine takes text only]' : img ? '[earlier screenshot, no longer shown]' : '[screenshot from before a restart, no longer available]' });
      }
    }
    const tail = m.content.slice(last);
    if (tail.trim()) parts.push({ type: 'text', text: tail });
    const pictures = parts.some((p) => p.type === 'image_url');
    out[i] = { ...m, content: pictures ? parts : parts.map((p) => p.text).join('\n') } as T;
  }
  return out;
}
