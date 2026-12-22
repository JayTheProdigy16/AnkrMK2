import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent('export async function resolve(s, c, next) { try { return await next(s, c); } catch (e) { if (s.startsWith(".")) return next(s + ".ts", c); throw e; } }'));

const local = new Map();
globalThis.localStorage = {
  getItem: key => local.get(key) ?? null,
  setItem: (key, value) => local.set(key, value),
  removeItem: key => local.delete(key),
};
globalThis.location = { protocol: 'http:', host: 'localhost:5173' };
globalThis.fetch = async () => new Response(null, {status:204});
let socket;
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  sent = [];
  constructor() { socket = this; }
  send(data) { this.sent.push(JSON.parse(data)); }
  receive(m) { this.onmessage({ data: JSON.stringify(m) }); }
};

// A transaction runs its requests before oncomplete, including requests added by onsuccess.
const kv = new Map(), written = [];
globalThis.indexedDB = {
  open() {
    const result = {
      transaction() {
        const pending = [];
        const store = {
          getAll() {},
          get(key) {
            const req = { result: structuredClone(kv.get(key)) };
            pending.push(req);
            return req;
          },
          put(v, key) { written.push(key); kv.set(key, structuredClone(v)); },
          delete(key) { kv.delete(key); },
        };
        const tx = { objectStore: () => store };
        queueMicrotask(() => { for (const req of pending) req.onsuccess?.(); tx.oncomplete(); });
        return tx;
      },
    };
    const request = { result };
    queueMicrotask(() => request.onsuccess());
    return request;
  },
};
const { initNodes, controlWorker } = await import('../src/lib/nodes.ts');
const { run, promoteWorker, resumeRuns, openSubagent } = await import('../src/lib/agent.ts');
const { onMemoryNotice } = await import('../src/lib/memoryNotice.ts');
const { makePane, reducer, bindState } = await import('../src/lib/store.ts');
const { loadState, saveState, flushState } = await import('../src/lib/persist.ts');
const lead = makePane({ id:'lead', ws:'w', title:'Pilot', runId:'r', node:'local', status:'thinking',
  messages:Array.from({length:70},(_,i)=>({id:'m'+i,role:'user',text:'msg '+i,ts:i})) });
const old = makePane({ id:'old',ws:'w',title:'Closed',messages:lead.messages.slice(0,1) });
let state = {
  panes:{},workspaces:[{id:'w',name:'Workspace',layout:null,focus:null,max:null}],activeWs:'w',
  palette:false,sidebar:true,archive:[{pane:old,closedAt:10}],
};
const dispatch = a => { state = reducer(state,a); };
bindState(() => state);
dispatch({type:'addPanes',panes:[lead]});
kv.set('state',{v:1,at:1,state});
state = await loadState();
const persist = async () => {
  saveState(state);
  flushState();
  await new Promise(resolve=>setTimeout(resolve,5));
};
await persist();
assert.equal(kv.get('state').v,2);
assert.equal(kv.get('pane/lead').messages,undefined);
assert.ok(kv.has('pane/lead/2'));
assert.ok(kv.has('pane/old/0'));
written.length = 0;
dispatch({type:'appendStream',pane:'lead',id:'m69',text:'!',reasoning:'',runId:'r',seen:7});
await persist();
assert.deepEqual(written.sort(),['pane/lead','pane/lead/2','state']);
state = await loadState();
assert.equal(state.panes.lead.messages[69].text,'msg 69!');
assert.equal(state.panes.lead.runSeen,7);
assert.equal(state.archive[0].pane.messages[0].text,'msg 0');
dispatch({type:'forgetArchived',id:'old'});
await persist();
assert.ok(!kv.has('pane/old/0') && !kv.has('pane/old'));

initNodes();
socket.receive({ t:'ready',node:{name:'local'} });
resumeRuns(dispatch,state);
const emit = (runId, seq, ev) => socket.receive({t:'run',runId,seq,ev});
emit('r',7,{type:'spawn',runId:'r.1',title:'Tests',task:'Check things',profile:'tester',background:true});
emit('r.1',0,{type:'workerState',state:'running',priority:0});
assert.equal(controlWorker('r.1','pause'),true);
assert.deepEqual(socket.sent.at(-1),{t:'control',runId:'r.1',action:'pause'});
emit('r.1',1,{type:'workerState',state:'paused',priority:0});
assert.equal(state.panes.lead.activity[0].state,'paused');
controlWorker('r.1','priority',5);
assert.equal(socket.sent.at(-1).priority,5);
controlWorker('r.1','resume');
emit('r.1',2,{type:'metrics',runId:'r.1',kind:'subagent',stats:{turns:3}});
emit('r.1',3,{type:'metrics',runId:'r.1.qc1',kind:'reviewer',stats:{turns:1}});
emit('r.1',4,{type:'handoff',result:{summary:'report',status:'completed',filesChanged:['src/a'],findings:[],checksPerformed:['pass'],unresolved:[],nextSteps:[]}});
emit('r.1',5,{type:'done',text:'report',turns:3});
const row = state.panes.lead.activity[0];
assert.equal(row.metrics.turns,3);
assert.equal(row.reviewers['r.1.qc1'].turns,1);
assert.equal(row.ended,true);
const n = socket.sent.length;
promoteWorker(dispatch,state.panes.lead,row);
assert.equal(socket.sent.length,n);
const copy = Object.values(state.panes).find(p=>p.workerEvidence);
assert.ok(copy && !copy.parentId);
run(dispatch,copy,'continue');
assert.equal(socket.sent.at(-1).req.message,'continue');
assert.match(socket.sent.at(-1).req.workerEvidence,/report/);
assert.equal(state.panes[copy.id].workerEvidence,undefined);
assert.equal(controlWorker('r.1','pause'),false);
emit('r',8,{type:'spawn',runId:'r.2',title:'Recover',task:'Check remaining work',background:true});
emit('r.2',0,{type:'error',message:'Interrupted by restart. Verify unfinished actions before continuing.'});
const interrupted = state.panes.lead.activity.find(r=>r.id==='r.2');
assert.equal(interrupted.result.status,'interrupted');
assert.equal(interrupted.ended,true);
dispatch({type:'patchPane',id:'lead',patch:{runId:undefined,status:'idle',resumeWorker:'r.2'}});
run(dispatch,state.panes.lead,'inspect before continuing');
assert.equal(socket.sent.at(-1).req.resumeWorker,'r.2');
assert.equal(state.panes.lead.resumeWorker,undefined);
for(let i=0;i<50;i++)dispatch({type:'activity',pane:'lead',row:{id:'task-'+i,title:'Task',ended:true}});
assert.equal(state.panes.lead.activity.filter(r=>r.ended).length,40);
console.log('ok migration, incremental storage, controls, isolated reviewer metrics, detached chat');

// Starting a new chat chooses a node asynchronously from the UI's point of view. Its children
// must inherit that node even before the original pane has rendered again.
const fresh = makePane({ id:'fresh', ws:'w', title:'Fresh' });
dispatch({ type:'addPanes', panes:[fresh] });
run(dispatch, fresh, 'test');
const rootId = state.panes.fresh.runId;
const workerId = rootId + '.1';
emit(rootId,0,{type:'spawn',runId:workerId,title:'Hidden',task:'Verify',background:true});
const child = Object.values(state.panes).find(p => p.runId === workerId);
assert.equal(child.node,'local');
emit(workerId,0,{type:'workerState',state:'running',priority:0});
emit(workerId,1,{type:'question',id:'q',question:'Which files?',options:['a.ts','b.ts'],multiSelect:true});
const reply = {text:'Also check imports',choices:['a.ts','b.ts'],multiple:true};
dispatch({type:'draftAnswer',pane:child.id,runId:workerId,id:'q',draft:reply});
assert.deepEqual(state.panes.fresh.messages.find(m => m.ask).ask.draft,reply);
assert.equal(state.panes[child.id].messages.find(m => m.ask).ask.multiSelect,true);
dispatch({type:'closePane',id:child.id});
await persist();
state = await loadState();
const sent = socket.sent.length;
assert.deepEqual(state.panes.fresh.messages.find(m => m.ask).ask.draft,reply);
resumeRuns(dispatch,state);
assert.ok(socket.sent.slice(sent).some(m => m.t === 'resume' && m.runs[workerId] === 2));
assert.equal(controlWorker(workerId,'pause'),true);
emit(workerId,2,{type:'answered',id:'q',answer:'a.ts'});
emit(workerId,3,{type:'error',message:'Interrupted by restart'});
assert.equal(state.panes.fresh.messages.find(m => m.ask)?.ask.answer,'a.ts');
assert.equal(state.panes.fresh.messages.find(m => m.ask).ask.draft,undefined);
assert.equal(state.panes.fresh.activity.find(r => r.id === workerId).result.status,'interrupted');
assert.ok(!Object.values(state.panes).some(p => p.runId === workerId));

// Reading a past conversation must never create a live question in the parent's chat.
const openWorker = openSubagent(dispatch,'fresh',workerId,'Hidden');
const req = socket.sent.at(-1);
assert.equal(req.t,'runlog');
socket.receive({t:'runlog',id:req.id,live:false,seq:0,events:[
  {type:'question',id:'q',question:'Which file?'},
  {type:'answered',id:'q',answer:'a.ts'},
  {type:'question',id:'q2',question:'Still there?'},
  {type:'error',message:'Interrupted by restart'},
]});
await openWorker;
const history = Object.values(state.panes).find(p => p.viewRun === workerId);
assert.equal(history.messages.find(m => m.ask?.id === 'q').ask.answer,'a.ts');
assert.equal(history.messages.find(m => m.ask?.id === 'q2').ask.expired,true);
assert.equal(state.panes.fresh.messages.filter(m => m.ask).length,1);

emit(rootId,1,{type:'tool',callId:'cmd',name:'run_command',args:'{}',state:'running'});
emit(rootId,2,{type:'toolOutput',callId:'cmd',text:'partial output'});
emit(rootId,3,{type:'error',message:'Interrupted by restart'});
const command = state.panes.fresh.messages.find(m => m.tool).tool;
assert.equal(command.state,'unknown');
assert.match(command.result,/Outcome unknown.*\npartial output/);
console.log('ok hidden worker recovery, historical questions, interrupted commands');

// Cancellations can arrive before the spawn batch has been placed, or after focus moved.
run(dispatch,state.panes.fresh,'start workers');
const leadRun = state.panes.fresh.runId;
const spawn = (seq, title) => {
  const runId = leadRun + '.' + title;
  emit(leadRun,seq,{type:'spawn',runId,title,task:'Check',background:true});
  return Object.values(state.panes).find(p => p.runId === runId);
};
const early = spawn(0,'early');
emit(early.runId,0,{type:'error',message:'stopped'});
const active = spawn(1,'active');
const sibling = spawn(2,'sibling');
await new Promise(resolve=>setTimeout(resolve,60));
assert.ok(!state.panes[early.id]);
dispatch({type:'focus',id:active.id});
emit(active.runId,0,{type:'question',id:'cancel-question',question:'Proceed?'});
const cancelled = {...row.result,status:'cancelled',summary:'Stopped by user'};
emit(active.runId,1,{type:'handoff',result:cancelled});
emit(active.runId,2,{type:'error',message:'stopped'});
assert.ok(!state.panes[active.id] && state.panes[sibling.id]);
assert.equal(state.workspaces[0].focus,'fresh');
assert.ok(state.panes.fresh.messages.find(m=>m.ask?.id==='cancel-question').ask.expired);
const receipt = state.panes.fresh.activity.find(r=>r.id===active.runId);
assert.ok(receipt.ended);
assert.deepEqual(receipt.result,cancelled);
const reopen = openSubagent(dispatch,'fresh',active.runId,'active');
socket.receive({t:'runlog',id:socket.sent.at(-1).id,live:false,seq:2,events:[
  {type:'handoff',result:cancelled},{type:'error',message:'stopped'},
]});
await reopen;
const reopened = Object.values(state.panes).find(p=>p.viewRun===active.runId);
assert.ok(reopened,'reopened transcript stays open');
emit(sibling.runId,0,{type:'error',message:'engine offline'});
emit(leadRun,3,{type:'error',message:'stopped'});
assert.equal(state.panes[sibling.id].status,'error');
assert.equal(state.panes.fresh.status,'idle');
const stale = makePane({...reopened,id:'old-cancelled',status:'idle'});
dispatch({type:'addPanes',panes:[stale]});
resumeRuns(dispatch,state);
assert.ok(!state.panes[stale.id] && state.panes[reopened.id], 'reload cleans old stopped panes and preserves reopened logs');
console.log('ok cancelled workers close, parent and failed workers stay, history reopens');

// Memory feedback is scoped to the live chat and only appears for successful operations.
const notes = [];
const unsubscribe = onMemoryNotice('fresh', note => notes.push(note));
run(dispatch,state.panes.fresh,'remember this');
const memoryRun = state.panes.fresh.runId;
let seq = 0;
const memoryTool = (name,args,result,error=false) => {
  const call = { type:'tool',callId:'memory-'+seq,name,args:JSON.stringify(args) };
  emit(memoryRun,seq++,{...call,state:'running'});
  emit(memoryRun,seq++,{...call,state:error?'error':'done',result,ms:5});
};
const edit = {path:'USER.md',action:'append',new_text:'- Prefers a minimal desktop.',reason:'Desktop preference'};
const saved = 'updated USER.md (124 bytes); saved as version abcdef1';
memoryTool('memory_edit',edit,'not saved',true);
memoryTool('memory_edit',edit,'updated USER.md (124 bytes)');
memoryTool('memory_search',{query:'desktop'},'No memory file mentions "desktop".');
memoryTool('memory_read',{path:'skills/ankr-self/SKILL.md'},'1\t# Skill');
memoryTool('memory_read',{},'Memory files (directory)');
assert.deepEqual(notes,[]);
emit(memoryRun,seq++,{type:'notice',text:'Memory '+saved+'.'});
memoryTool('memory_edit',edit,saved);
memoryTool('memory_search',{query:'desktop'},'USER.md:1 (User): # User - Prefers a minimal desktop.');
memoryTool('memory_read',{path:'wiki/setup.md'},'1\t# Desktop setup\n2\tDetails');
memoryTool('memory_edit',{action:'delete',path:'wiki/setup.md',reason:'Old setup'},'deleted wiki/setup.md (deleted); saved as version 223abcd');
assert.deepEqual(notes,[
  {label:'Saved to memory',detail:'Prefers a minimal desktop.'},
  {label:'From memory',detail:'Prefers a minimal desktop.'},
  {label:'From memory',detail:'Desktop setup'},
  {label:'Removed from memory',detail:'Old setup'},
]);
assert.ok(!state.panes.fresh.messages.some(m => m.text === 'Memory '+saved+'.'));
memoryTool('memory_read',{path:'USER.md'},'1\t- password is example123');
assert.equal(notes.at(-1).detail,'Your preferences');
unsubscribe();
memoryTool('memory_edit',edit,saved);
assert.equal(notes.length,5);
console.log('ok live memory notices, empty results, failed edits and secret filtering');

// A suspended tab may flush much later than the change that scheduled its save.
const now = Date.now;
try {
  const at = now() + 1000;
  Date.now = () => at;
  saveState(state);
  kv.set('state', {v:1,at:at+100,state});
  local.set('ankr.state.backup',JSON.stringify({v:1,at:at+100,state}));
  Date.now = () => at+5000;
  flushState();
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(kv.get('state').at,at+100);
  assert.equal(JSON.parse(local.get('ankr.state.backup')).at,at+100);
} finally { Date.now = now; }
console.log('ok delayed saves preserve newer snapshots');
