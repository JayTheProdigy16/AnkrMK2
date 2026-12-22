import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readContextFile } from '../server/context.ts';
import { Throughput } from '../server/throughput.ts';
import { EngineRegistry } from '../server/engines.ts';
import { Scheduler } from '../server/scheduler.ts';
import { TokenMeter, compact, exportMarks, importMarks, isOverflow, serializeConversation } from '../server/compaction.ts';
import { DEFAULT_POLICY } from '../server/config.ts';

const dir = await mkdtemp(join(tmpdir(),'ankr-context-'));
try {
  const a = {}, b = {};
  const read = (run, offset, limit, id, shown = () => true) => readContextFile(run,dir,{path:'sample',offset,limit},id,shown);
  await writeFile(join(dir,'sample'),'A\nB\nC\nD\nE');
  assert.match(await read(a,1,3,'one'),/3\tC/);
  const overlap = await read(a,2,4,'two');
  assert.doesNotMatch(overlap,/2\tB|3\tC/);
  assert.match(overlap,/4\tD\n5\tE/);
  assert.match(await read(a,1,5,'three'),/^File unchanged/);
  assert.match(await read(a,1,2,'four',()=>false), /1\tA/, 'compaction makes the text available again');
  assert.match(await read(b,1,2,'five'),/1\tA/, 'each sibling sees the actual contents');
  const middle = {};
  await read(middle, 2, 2, 'inside');
  assert.match(await read(middle, 1, 5, 'sides'), /1\tA\n4\tD\n5\tE/, 'render holes either side of the earlier range');
  await writeFile(join(dir,'sample'),'Z\nB\nC\nD\nE');
  assert.match(await read(a,1,5,'six'),/1\tZ/,'same-size rewrite invalidates old snapshot');
  await symlink('/etc/passwd',join(dir,'outside'));
  await assert.rejects(readContextFile(a,dir,{path:'outside'},'bad',()=>true));
  await writeFile(join(dir,'sample'),'X'.repeat(30001)+'\nlast');
  await read(a,1,2,'seven');
  assert.match(await read(a,1,2,'eight'),/1\tX+/, 'truncated line not falsely marked complete');
  await writeFile(join(dir,'sample'),'x'.repeat(2200000)+'\nfirst\nsecond\nthird');
  assert.match(await read(a,1,1,'large'),/line 1 truncated/);
  assert.match(await read(a,2,1,'page'),/2\tfirst\n… .*offset=3/);
  assert.match(await read(a,2,3,'next'),/3\tsecond\n4\tthird$/);
  assert.equal(await read(a,5,1,'past'),'(end of file)');
  await assert.rejects(readContextFile(a,dir,{path:'sample'},'cancelled',()=>false,AbortSignal.abort()),{name:'AbortError'});
} finally { await rm(dir,{recursive:true,force:true}); }

const rates = new Throughput();
const leave = rates.enter(0);
assert.equal(rates.enter(0)(),2);
assert.equal(leave(),2);
for(let i=0;i<3;i++) {
  rates.observe(1,5000,100,1000,1000);
  rates.observe(2,3000,32,1000,1000);
}
assert.equal(rates.capacity(4,Date.now()),1, 'repeated aggregate throughput loss lowers background cap');
assert.equal(rates.capacity(4,Date.now()+301000),4,'stale samples expire');
assert.equal(rates.reloadMs(10000,Date.now()),2000);
const engine = (id) => ({status:{id,label:id,model:'same',state:'up',roles:['interactive','subagent','background'],slots:{busy:0},limit:1,gpus:[]},cooling:()=>false,throughput:new Throughput()});
const a = engine('A'), b = engine('B');
b.throughput = rates;
const scheduler = new Scheduler({list:()=>[a,b]}, {...DEFAULT_POLICY,maxActive:10,maxSubagents:10},()=>null);
scheduler.poolWaitMs = 0;
const ask = (settings) => scheduler.acquire({messages:[],priority:'subagent',...settings},new AbortController().signal,()=>{});
const held = await ask({engine:'A'});
const cached = ask({prefer:'A',pooled:true,messages:[{role:'user',content:'x'.repeat(40000)}]});
assert.equal(scheduler.jobs().filter(j=>j.state==='queued').length,1,'an expensive re-prefill waits for the cached engine');
const fresh = await ask({pool:['A'],pooled:true});
assert.equal(fresh.engine,b);
fresh.release();
held.release();
const warmed = await cached;
assert.equal(warmed.engine,a);
warmed.release();

const strict = await ask({pool:['B'], prefer:'A', poolStrict:true, pooled:true, spread:true});
assert.equal(strict.engine,b,'a stale engine preference cannot defeat strict routing');
strict.release();
b.status.slots.queued = 1;
const queued = await ask({pool:['B','A']});
assert.equal(queued.engine,a,'an engine with queued external work is not idle');
queued.release();
b.status.slots.queued = 0;

// A measured queue can be more expensive than a cold context reload. No real timer needed.
for (let i = 0; i < 3; i++) a.throughput.observe(1, 1000, 100, 1000, 29000);
// Only with rebalance on: by default a bound conversation is not moved (see Scheduler.rebalance).
scheduler.rebalance = true;
const slow = await ask({engine:'A'});
const migrated = await ask({prefer:'A',pooled:true,messages:[{role:'user',content:'x'.repeat(40000)}]});
assert.equal(migrated.engine,b,'expected wait exceeds the measured cold prefill time');
migrated.release();
slow.release();
scheduler.rebalance = false;

const first = await ask({engine:'A',group:'same'});
const sibling = ask({engine:'A',group:'same'});
const other = ask({engine:'A',group:'other'});
first.release();
assert.equal(await Promise.race([sibling.then(()=>1), other.then(()=>2)]),2,'a large team yields to a waiting conversation');
(await other).release();
(await sibling).release();

b.status.limit = 4;
const busy = await ask({engine:'B'});
const adaptive = ask({engine:'B'});
assert.ok(scheduler.jobs().some(j=>j.state==='queued'));
const chat = await ask({engine:'B', priority:'interactive'});
chat.release();
busy.release();
(await adaptive).release();
const blocker = await ask({engine:'A'});
const low = ask({engine:'A',urgency:()=>-1});
let urgency = -3;
const high = ask({engine:'A',urgency:()=>urgency});
urgency = 10;
blocker.release();
assert.equal(await Promise.race([low.then(()=>1), high.then(()=>2)]),2,'re-prioritize an already queued worker');
(await high).release();
(await low).release();

assert.ok(isOverflow('400 context_length_exceeded'));
assert.ok(isOverflow('prepared prompt exceeds Engine max_context 131072'));
const msgs = [{role:'system',content:'stable'},{role:'user',content:'initial goal here'}];
const pair=(id,name,args,content)=>{
  msgs.push({role:'assistant',content:'',tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}, {role:'tool',tool_call_id:id,content});
};
pair('patch','apply_patch',{edits:[{path:'a.ts'},{path:'b.ts'}]},'Updated');
pair('wrapped','apply_patch',{arguments:{edits:JSON.stringify([{path:'nested.ts'}])}},'Updated');
pair('bad','edit_file',{path:'missing'},'error: file missing');
pair('test','run_tests',{command:'npm test'},'exit 1\nFAIL');
pair('preview','run_tests',{command:'npm test'},'[Output too long to show in full: preview]\n\nexit 0\nThis fixture contains a line saying\nexit 1');
pair('unknown','write_file',{path:'not_verified'},'Interrupted: the node stopped');
for(let i=0;i<15;i++) pair('r'+i,'read_file',{path:'p'+i},'evidence '.repeat(200));
msgs.push({role:'user',content:'latest direction'});
let prompts=[];
const summarize=async (_s,p)=>{prompts.push(p);return {text:'working recap',truncated:false};};
const run=()=>compact(msgs,[],4096,new TokenMeter(),summarize,'manual',new AbortController().signal,'Current tasks');
const result=await run();
assert.deepEqual(result.modifiedFiles,['a.ts','b.ts','nested.ts']);
assert.match(msgs.find(m=>m.content.includes('Earlier session summary')).content,/unknown outcome/);
assert.match(msgs.find(m=>m.content.includes('Earlier session summary')).content,/run_tests test — failed/);
assert.match(msgs.find(m=>m.content.includes('Earlier session summary')).content,/run_tests preview — returned successfully/);
assert.match(msgs.find(m=>m.content.includes('Earlier session summary')).content,/Current tasks/);
assert.ok(prompts.length>1 && prompts[0].includes('initial goal here'));
assert.equal(msgs.at(-1).content,'latest direction');
const marks=exportMarks(msgs);
msgs.splice(0,msgs.length,...structuredClone(msgs));
importMarks(msgs,marks);
msgs.push({role:'assistant',content:'additional answer'},{role:'user',content:'another request'});
await run();
assert.equal(msgs.filter(m=>m.content.includes('Earlier session summary')).length,1,'incremental recovery merges the old checkpoint');
assert.match(msgs.find(m=>m.content.includes('Earlier session summary')).content,/unknown outcome/);
const history = [
  {role:'system',content:'sys'},
  {role:'user',content:'initial request'},
  {role:'assistant',content:'chunk '.repeat(2400)},
  {role:'user',content:'keep this request'}
];
const prior = serializeConversation(history.slice(1,3));
const chunks = [];
await compact(history,[],2048,new TokenMeter(),async (_s,p)=>{
  assert.ok(p.length <= 4150,'a long intermediate handoff must fit alongside the new chunk');
  chunks.push(p.match(/<conversation>\n([\s\S]*)\n<\/conversation>/)[1]);
  return {text:'x'.repeat(3200),truncated:false};
},'manual',new AbortController().signal);
assert.equal(chunks.join(''),prior,'a long summary does not silently drop any of the new evidence');

// llama.cpp exposes a file path in props and a potentially different request id in
// /v1/models. Neither the old id, context size nor throughput may survive a swap.
const originalFetch = globalThis.fetch;
try {
  let model = 'alpha', ctx = 8192;
  globalThis.fetch = async url => Response.json({
    '/health':{status:'ok'},
    '/props':{model_path:'/models/'+model+'.gguf',total_slots:1},
    '/slots':[],
    '/v1/models':{data:[{id:'provider/'+model,context_length:ctx}]}
  }[new URL(url).pathname]);
  const host = {gpusFor:()=>({gpus:[],vramMiB:0})};
  const reg = new EngineRegistry([{id:'fake',url:'http://fake.invalid',kind:'llamacpp'}],[],host);
  const e = reg.get('fake');
  await e.probe(host);
  const originalRates = e.throughput;
  assert.equal(e.status.model,'provider/alpha');
  assert.equal(e.status.ctx,8192);
  model = 'beta';
  ctx = undefined;
  await e.probe(host);
  assert.equal(e.status.model,'provider/beta');
  assert.equal(e.status.ctx,undefined);
  assert.notEqual(e.throughput,originalRates);
} finally {globalThis.fetch = originalFetch;}
console.log('ok shared reads, context recovery, learned admission, cache cost, fairness');

// A compaction uses the same budget as an ordinary request and accounts for reported
// cache hits, even if the next attempt would exceed the team's turn limit.
const { Agents }=await import('../server/agents.ts');
const scratch=await mkdtemp(join(tmpdir(),'ankr-inference-'));
try {
  const agents=new Agents({addTokens(){}},{workspaceRoot:join(scratch,'ws'),memory:{archive:false,dream:false},schedules:false,
    performance:{maxTurns:1,maxOutputTokens:24,journal:false}});
  await agents.memory.skills();
  const run=agents.newRun('r','test','sample');
  const history=()=>[{role:'system',content:'sys'},{role:'user',content:'one'},{role:'assistant',content:'two'},{role:'user',content:'three'}];
  let calls=0;
  const engine={status:{id:'engine',ctx:8192},async *chat(req) {
    calls++;
    assert.equal(req.maxTokens,24);
    yield {text:'recap'};
    yield {usage:{prompt:300,cached:200,completion:8},finish:'stop'};
  }};
  assert.equal(await agents.compact(run,history(),[],engine,'j','manual'),true);
  assert.equal(run.budget.turns,1);
  assert.equal(run.budget.output,8);
  assert.equal(run.budget.uncached,100);
  assert.equal(run.budget.reserved,0);
  assert.equal(run.usage.received,8);
  assert.equal(run.stats.cached,200);
  assert.equal(await agents.compact(run,history(),[],engine,'j','manual'),false);
  assert.equal(calls,1);
  await agents.logChain;
} finally {await rm(scratch,{recursive:true,force:true,maxRetries:4});}
console.log('ok shared compaction accounting');
