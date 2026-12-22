import { findSecret, redactSecrets } from '../../server/secrets';
import type { RunEvent } from '../../server/types';

export interface MemoryNotice {
  label: 'Saved to memory' | 'Removed from memory' | 'From memory';
  detail: string;
}

// Live only. Never put a second copy of a memory into the persisted chat or its history.
const listeners = new Map<string, (notice: MemoryNotice) => void>();

export function onMemoryNotice(pane: string, show: (notice: MemoryNotice) => void) {
  listeners.set(pane, show);
  return () => { listeners.delete(pane); };
}

const topic = (path: string) => {
  if (path === 'USER.md') return 'Your preferences';
  if (path === 'SOUL.md') return 'How Ankr works with you';
  if (path === 'MEMORY.md') return 'Saved notes';
  return path.split('/').pop()?.replace(/\.md$/, '').replace(/[-_]+/g, ' ') ?? '';
};

function brief(value: unknown) {
  if (typeof value !== 'string' || findSecret(value)) return '';
  const text = redactSecrets(value).replace(/\s+/g, ' ').trim().replace(/^[-*] /, '');
  return text.length > 100 ? text.slice(0, 99).trimEnd() + '…' : text;
}

export function notifyMemory(pane: string, event: Extract<RunEvent, { type: 'tool' }>) {
  const show = listeners.get(pane);
  if (!show || event.state !== 'done' || !event.name.startsWith('memory_')) return;
  let args;
  try { args = JSON.parse(event.args); } catch { return; }
  const path = typeof args?.path === 'string' ? args.path.replace(/^\/*(memory\/)?/, '') : '';
  const { result } = event;
  if (event.name === 'memory_search') {
    // Only announce a real hit. A search may return unrelated passages alongside it.
    const hit = result.match(/^(?:USER|SOUL|MEMORY|wiki\/(?!index\.md)[^\n]+?)\.md:\d+.*$/m)?.[0];
    if (!hit) return;
    const query = brief(args?.query);
    if (!query) return;
    // Ranked results flatten paragraphs. Only quote a short bullet that matches the query.
    const fact = hit.split(/\s+[-*]\s+/).slice(1).find(line =>
      line.length <= 100 && !line.endsWith('…') && line.toLowerCase().includes(query.toLowerCase()));
    const detail = brief(fact) || query;
    if (detail) show({ label: 'From memory', detail });
    return;
  }
  if (!path || /^(skills\/|prompts\/|wiki\/index\.md$)/.test(path)) return;
  const fallback = brief(topic(path));
  if (event.name === 'memory_read') {
    const lines = result.split('\n').filter(line => /^\d+\t\s*\S/.test(line));
    if (!lines.length) return;
    const heading = lines[0].match(/^\d+\t#+\s+(.+)/)?.[1];
    const facts = lines.filter(line => /^\d+\t[-*] /.test(line));
    const detail = facts.length === 1 ? brief(facts[0].split('\t')[1])
      : heading && !/^(User|Memory|Soul)$/i.test(heading) ? brief(heading) : '';
    show({ label: 'From memory', detail: detail || fallback });
  } else if (event.name === 'memory_edit' && /; saved as version [a-f0-9]+/i.test(result)) {
    const removed = args.action === 'delete' || (args.action === 'replace' && args.new_text === '');
    const fact = args.action === 'append' && typeof args.new_text === 'string' ? args.new_text.trim() : '';
    const detail = (fact && !fact.includes('\n') && brief(fact)) || brief(args.reason) || fallback;
    show({ label: removed ? 'Removed from memory' : 'Saved to memory', detail });
  }
}
