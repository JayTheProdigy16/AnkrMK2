import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const { Memory, findSecret, redactSecrets } = await import(new URL('../server/memory.ts', import.meta.url).href);
let n = 0; const ok = (s) => { n++; console.log('ok', s); };
const dir = mkdtempSync(join(tmpdir(), 'mem-'));
const m = new Memory(dir, {});
const listing = await m.read();
assert.match(listing, /MEMORY\.md/); assert.match(listing, /wiki\/index\.md/);
const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
assert.match(git('log', '--format=%s'), /memory: initial files/);
assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'history.jsonl\n.dream.json\n');
ok('init seeds files and versions them');

let r = await m.edit({ path: 'USER.md', action: 'append', new_text: '- Prefers British spelling.', reason: 'spelling preference' });
assert.match(r, /updated USER\.md .* saved as version [0-9a-f]{7}/);
assert.match(readFileSync(join(dir, 'USER.md'), 'utf8'), /Prefers British spelling\.\n$/);
r = await m.edit({ path: 'USER.md', action: 'replace', old_text: 'British', new_text: 'Australian', reason: 'correction' });
assert.match(readFileSync(join(dir, 'USER.md'), 'utf8'), /Australian/);
await assert.rejects(m.edit({ path: 'USER.md', action: 'replace', old_text: 'nope', new_text: 'x', reason: 'r' }), /not found/);
await m.edit({ path: 'wiki/homelab.md', action: 'write', new_text: '# Homelab\nserver1 runs NixOS.', reason: 'new page' });
await assert.rejects(m.edit({ path: 'notes.txt', action: 'write', new_text: 'x', reason: 'r' }), /Markdown/);
await assert.rejects(m.edit({ path: 'other.md', action: 'write', new_text: 'x', reason: 'r' }), /SOUL\.md, USER\.md, MEMORY\.md/);
await assert.rejects(m.edit({ path: '../escape.md', action: 'write', new_text: 'x', reason: 'r' }), /memory files are|escapes/);
await assert.rejects(m.edit({ path: 'USER.md', action: 'delete', reason: 'r' }), /only wiki pages/);
ok('edit: append, replace, write wiki page; bad paths and actions refused');

await assert.rejects(m.edit({ path: 'USER.md', action: 'append', new_text: 'ssh password: hunter2!!', reason: 'r' }), /not saved: .*a password/);
await assert.rejects(m.edit({ path: 'USER.md', action: 'append', new_text: 'token ghp_abcdefghijklmnopqrstuvwxyz123', reason: 'r' }), /API token/);
assert.equal(findSecret('My password manager is 1Password'), null);
assert.equal(redactSecrets('user admin pass Secret123!@@ ok'), 'user admin pass [redacted] ok');
assert.equal(redactSecrets("sshpass -p 'abc' ssh x"), 'sshpass -p [redacted] ssh x');
assert.equal(redactSecrets('pass the salt'), 'pass the salt');
ok('secrets refused in memory and redacted in summaries');

assert.match(await m.search('nixos'), /wiki\/homelab\.md:1 \(Homelab\): .*server1 runs NixOS\./);
assert.match(await m.read('wiki/homelab.md'), /^1\t# Homelab\n2\tserver1 runs NixOS\./);
assert.match(m.resident(), /<USER\.md>[\s\S]*Australian[\s\S]*<\/USER\.md>/);
ok('search, read, resident');

m.archive({ ts: 1, thread: 't', workspace: 'w', title: 'a', summary: 'one pass hunter2x' });
m.archive({ ts: 2, thread: 't', workspace: 'w', title: 'b', summary: 'two' });
let p = await m.pending();
assert.equal(p.entries.length, 2); assert.equal(p.entries[0].summary, 'one pass [redacted]'); assert.equal(p.upto, 2);
await m.setState({ cursor: 1 });
p = await m.pending(); assert.equal(p.entries.length, 1); assert.equal(p.entries[0].title, 'b');
ok('archive, pending, cursor');

// manual edit outside Ankr is saved as its own version first
const { writeFileSync } = await import('node:fs');
writeFileSync(join(dir, 'SOUL.md'), readFileSync(join(dir, 'SOUL.md'), 'utf8') + '- Hand edit.\n');
await m.edit({ path: 'MEMORY.md', action: 'append', new_text: '- Fact.', reason: 'fact' });
assert.match(git('log', '-2', '--format=%s'), /memory: fact\nmemory: edits made outside Ankr/);
ok('outside edits get their own version');

// dream-style batched edits, then log and restore
await m.edit({ path: 'MEMORY.md', action: 'append', new_text: '- Dream fact A.', reason: 'a' }, { commit: false });
await m.edit({ path: 'wiki/topic.md', action: 'write', new_text: '# Topic', reason: 'b' }, { commit: false });
const sha = await m.commitAll('dream: added two facts');
assert.match(sha, /^[0-9a-f]{7,}$/);
const log = await m.log();
assert.match(log, /dream: added two facts/); assert.match(log, /\+- Dream fact A\./); assert.match(log, /wiki\/topic\.md/);
assert.match(await m.versions(), /dream: added two facts/);
const res = await m.restore(sha);
assert.match(res, /restored to how it was before/);
assert.doesNotMatch(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), /Dream fact A/);
assert.ok(!existsSync(join(dir, 'wiki/topic.md')), 'page created by that version is removed');
assert.ok(existsSync(join(dir, 'history.jsonl')), 'history untouched by restore');
await assert.rejects(m.restore('zzzz'), /not a version id/);
ok('dream batch commit, log diff, restore (incl. new files), bad id');
// The same compare-and-save path is used by the desktop and browser Memory panes.
const note = 'wiki/desktop-layout.md';
const creating = { action:'create', path:note, text:'# Desktop layout\n\nCompact sidebar' };
assert.equal((await m.browse()).editable,true);
await m.change(creating);
assert.match(await m.view('wiki/index.md'),/\[Desktop layout\]\(desktop-layout.md\)/);
await assert.rejects(m.change(creating),/already exists/);
const original = await m.view(note);
await m.change({action:'update',path:note,original,text:'# Desktop layout\n\nNarrow sidebar'});
await assert.rejects(m.change({action:'update',path:note,original,text:'overwrite'}),/changed elsewhere/);
await assert.rejects(m.change({action:'delete',path:note,original}),/changed elsewhere/);
const updated = await m.view(note);
await m.change({action:'delete',path:note,original:updated});
const deletion = (await m.browse()).versions[0];
assert.match(deletion.subject,/Deleted wiki\/desktop-layout.md/);
await assert.rejects(m.view(note),/no memory file/);
assert.doesNotMatch(await m.view('wiki/index.md'),/desktop-layout/);
await m.restore(deletion.sha);
assert.equal(await m.view(note),updated);
assert.match(await m.view('wiki/index.md'),/desktop-layout/);
ok('create, update, delete, index links and recovery through version history');

const user = await m.view('USER.md');
await m.change({action:'append',path:'USER.md',text:'- Use a compact sidebar.'});
assert.match(m.resident(),/Use a compact sidebar/);
await assert.rejects(m.change({action:'update',path:'USER.md',original:user,text:'stale'}),/changed elsewhere/);
const current = await m.view('USER.md');
await assert.rejects(m.change({action:'delete',path:'USER.md',original:current}),/only wiki/);
await assert.rejects(m.change({action:'delete',path:'wiki/index.md',original:await m.view('wiki/index.md')}),/only wiki/);
await assert.rejects(m.change({action:'update',path:'USER.md',text:'oops'}),/Missing original/);
await assert.rejects(m.change({action:'create',path:'wiki/../USER.md',text:'oops'}),/Invalid/);
await assert.rejects(m.change({action:'update',path:'USER.md',original:current,text:'password: secret123'}),/not saved/);
m.setBuiltin('skills/read-only/SKILL.md','built-in');
await assert.rejects(m.change({action:'update',path:'skills/read-only/SKILL.md',original:'built-in',text:'overwrite'}),/read-only/);
assert.equal(await m.view('USER.md'),current);
ok('always-loaded facts, protected files, duplicate and stale writes, secrets');

const outside = 'wiki/outside.md';
writeFileSync(join(dir,outside),'password: example123\n- Keep it simple.\n');
const masked = await m.view(outside);
assert.doesNotMatch(masked,/example123/);
await assert.rejects(m.change({action:'update',path:outside,original:masked,text:'Removed the masked line'}),/masked lines/);
await assert.rejects(m.change({action:'update',path:outside,original:masked,text:masked+'password: newvalue\n'}),/not saved/);
await m.change({action:'update',path:outside,original:masked,text:masked.replace('simple','short')});
assert.equal(readFileSync(join(dir,outside),'utf8'),'password: example123\n- Keep it short.\n');
ok('editing around masked lines preserves hidden text');
console.log(`${n} memory checks passed`);
