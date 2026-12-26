/**
 * Pictures in tool results (window screenshots from the desktop tool). Results stay strings
 * everywhere (history, checkpoints, compaction, the UI): a picture is a short marker in the text,
 * and the picture itself is held here, in memory. Only when a request goes to an engine are
 * markers turned into image parts, and only for the most recent few views: older ones (and any
 * from before a restart) become a line of text, so the context does not fill with stale screens.
 */
import type { Turn } from './types.ts';

const MARK = /⟦image:([a-z0-9]+)⟧/g;
/** A window's controls in a desktop view: only the newest few views keep them on the wire. */
const TREE = /⟦tree⟧([\s\S]*?)⟦\/tree⟧/g;
export const treeSection = (s: string) => `⟦tree⟧${s}⟦/tree⟧`;
/** Pictures held (about 0.4 MB each at the desktop's size): enough for every run's recent views. */
const KEEP = 120;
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
 * Messages for the wire: tool results with pictures or controls are "views". The newest views keep
 * their pictures (as OpenAI image parts) and controls; older ones carry a line of text instead.
 *
 * Where "older" starts moves only every `batch` views, keeping at least `keep` (2 to 7 pictures): between moves each
 * request is the previous one with the new steps appended, which is what an engine's prompt cache
 * can reuse. (Some engines can only resume from the end of the previous request: changing any
 * earlier message, as moving the line on every step did, has them read the whole conversation
 * again, seconds per step.) Pictures are also costly to keep, every request, so the line does move; each move has such an
 * engine read the whole conversation again (half a minute at 180K tokens), so it moves seldom.
 * `vision` false: every picture is text. Messages without markers pass through as they are.
 */
export function wireImages<T extends Turn | Record<string, any>>(messages: T[], vision: boolean, keep = 2, batch = 6): T[] {
  const isView = (m: any) => typeof m.content === 'string' && (hasImages(m.content) || m.content.includes('⟦tree⟧'));
  const views = messages.flatMap((m, i) => (isView(m) ? [i] : []));
  if (!views.length) return messages;
  const n = views.length;
  const from = n <= keep ? 0 : Math.floor((n - keep) / batch) * batch;
  const fresh = new Set(views.slice(from));
  const out = messages.slice();
  for (const i of views) {
    const m = out[i] as any;
    const recent = fresh.has(i);
    let content: string = m.content.replace(TREE, (_: string, body: string) => (recent ? body : '(controls from this earlier view omitted: they are out of date)'));
    if (!hasImages(content)) { out[i] = { ...m, content } as T; continue; }
    const parts: any[] = [];
    let last = 0;
    for (const hit of content.matchAll(MARK)) {
      const before = content.slice(last, hit.index);
      if (before.trim()) parts.push({ type: 'text', text: before });
      last = hit.index! + hit[0].length;
      const img = store.get(hit[1]);
      if (img && vision && recent && m.role === 'tool') parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } });
      // An earlier view's line must not depend on whether its picture is still held (pictures leave
      // the store as new ones come): that would change an old message, and the cache with it.
      else parts.push({ type: 'text', text: !vision ? '[screenshot not shown: this engine takes text only]' : !recent ? '[earlier screenshot, no longer shown]' : '[screenshot no longer available]' });
    }
    const tail = content.slice(last);
    if (tail.trim()) parts.push({ type: 'text', text: tail });
    out[i] = { ...m, content: parts.some((p) => p.type === 'image_url') ? parts : parts.map((p) => p.text).join('\n') } as T;
  }
  return out;
}
