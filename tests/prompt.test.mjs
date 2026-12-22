// Bound the built-in first turn independently of the user's notes, hosts and skills.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenMeter } from '../server/compaction.ts';
import { toPromptMessages } from '../server/prompttools.ts';

const home = await mkdtemp(join(tmpdir(), 'ankr-prompt-'));
process.env.ANKR_HOME = home;
process.env.ANKR_CONFIG = join(home, 'node.json');
try {
  const { Agents } = await import('../server/agents.ts');
  const agents = new Agents({}, {
    schedules: false, memory: { archive: false, dream: false },
    workers: { claude: { enabled: false }, codex: { enabled: false } },
  });
  await agents.memory.ready;
  const system = agents.system('main', 'orchestrator');
  const tools = agents.toolsFor('orchestrator', {});
  const messages = [{ role: 'system', content: system }, { role: 'user', content: 'Hello.' }];
  const fallback = toPromptMessages(messages, tools);

  // TokenMeter uses four characters per token before an engine reports usage.
  // Keep headroom for platform differences, without masking a return to ~9.5k.
  const meter = new TokenMeter();
  const nativeSize = meter.tokens(messages, tools);
  const fallbackSize = meter.tokens(fallback, []);
  assert.ok(nativeSize < 6200, `native first turn grew to ~${nativeSize} tokens`);
  assert.ok(fallbackSize < 6200, `prompt-mode first turn grew to ~${fallbackSize} tokens`);

  // Savings must not come from silently hiding capabilities or switching to lean mode.
  assert.match(system, /## Task list[\s\S]*## Quality control[\s\S]*## Memory[\s\S]*## Skills/);
  assert.equal(new Set(tools.map(t => t.function.name)).size, 35);
  const block = fallback[0].content.match(/<tools>\n([\s\S]+?)\n<\/tools>/);
  assert.deepEqual(block[1].split('\n').map(line => JSON.parse(line)), tools.map(t => t.function));
  assert.equal(agents.system('main', 'orchestrator'), system, 'stable cache prefix');
  assert.match(system, /A clear request authorizes the work through verification/);
  assert.match(system, /Never turn a one-task instruction into a standing rule/);

  // An existing long conversation should lose a revoked rule even after a node restart,
  // when the cached system message is the only copy of the old prompt available.
  const rule = '- Ask before starting any work.';
  const scoped = '- Ask before publishing a release.';
  const edit = (action, fields) => agents.memory.edit({ path: 'SOUL.md', action, ...fields });
  await edit('append', { new_text: scoped + '\n' + rule });
  const history = [
    { role: 'system', content: agents.system('main', 'orchestrator') },
    { role: 'user', content: 'x'.repeat(25000) },
  ];
  assert.ok(history[0].content.includes(rule));
  await edit('replace', { old_text: rule, new_text: '' });
  const fresh = agents.system('main', 'orchestrator');
  assert.equal(agents.promptUpdate('long', history, fresh), '');
  assert.equal(history[0].content, fresh);
  assert.ok(!history[0].content.includes(rule));
  assert.ok(history[0].content.includes(scoped));
  console.log(`First turn with ${tools.length} tools, estimated tokens ${nativeSize} native / ${fallbackSize} prompt mode`);
} finally {
  await rm(home, { recursive: true, force: true });
}
