import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { SessionMap } from '../src/session-map.js';
import { MemoryTransport } from '../src/memory-transport.js';
import { StreamingCardManager } from '../src/cards/streaming.js';
import { SurfaceStateStore } from '../src/surface-state.js';
import { registerMobileSurface } from '../src/mobile-runtime.js';
import { setActiveLocale } from '../src/i18n/index.js';

const quiet={info(){},debug(){},warn(...args){console.warn(...args)},error:console.error};
const wait=()=>new Promise(r=>setTimeout(r,40));
test('explicit archived history is read-only and omitted from the active session list without changing the binding',async()=>{
  setActiveLocale('zh-CN'); const root=mkdtempSync(join(tmpdir(),'dsh-mobile-'));
  try{
    const a=join(root,'alpha'),b=join(root,'beta');mkdirSync(a);mkdirSync(b);
    const tr=new MemoryTransport({ dir: root, pollIntervalMs: 60000 });await tr.start();tr.timer?.unref?.(); tr.stop=async()=>{};
    const outputs=[];
    const map=new SessionMap(join(root,'map.json'),()=>`fresh-${Date.now()}`,quiet);map.set('chat-a','a1');await map.setCwd('chat-a',a);
    const rows=[{sessionId:'archive',title:'Archived',cwd:b,archived:true},{sessionId:'a1',title:'A current',cwd:a},{sessionId:'a2',title:'A saved',cwd:a},{sessionId:'b1',title:'B first',cwd:b},{sessionId:'b2',title:'B second',cwd:b}];
    const listSessions=async(options)=>{const result=rows.map(r=>({...r})).filter(r=>options?.archived===true?r.archived===true:r.archived!==true);return (options?.scope==='chat'||options?.scope==='workspace')?result.filter(r=>r.sessionId.startsWith('a')):result;};
    const logs={b2:{events:[]},archive:{events:[{type:'assistant/message',data:{message:{content:[{type:'text',text:'ARCHIVED-HISTORY'}]}}}]}};for(let i=0;i<13;i++){logs.b2.events.push({type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:`history-message-${i}`}]}},{type:'assistant/message',data:{message:{content:[{type:'text',text:`history-answer-${i}`}]}}});}
    const resumed=[],reads=[];const workspaces=[{id:'wa',title:'Alpha',path:a},{id:'wb',title:'Beta',path:b}];
    const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:a,cards:new StreamingCardManager(tr,{throttleMs:1,logger:quiet}),surfaceState:new SurfaceStateStore(join(root,'surface.json'),quiet),
      agentStore:{get:()=>undefined,resume:async(sessionId)=>{resumed.push(sessionId);return {session:{id:sessionId}}; }},
      readSession:async(id)=>{reads.push(id);if(logs[id]===undefined)throw new Error('not found');return logs[id];},
      getWorkspaceRegistry:()=>({get:(id)=>{const w=workspaces.find(w=>w.id===id);return w?{...w,setTitle:async(name)=>{w.title=name;},status:async()=>'ok'}:undefined;},list:()=>workspaces,archivedSessionIds:['archive']}),listSessions:listSessions,onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{},
    });registerMobileSurface(bridge,tr);
    const dispatch=async(text)=>{const [name,...args]=text.slice(1).split(' ');const command=bridge.commands.find(name);if(command.name!==name)throw Error('wrong command');const result=await command.handler({chatId:'chat-a',rawInput:args.length ? ' '+args.join(' ') : ''});await wait();return result;};
    const lastFresh=()=>tr.outbox().filter(r=>r.kind==='card').at(-1).card;
    assert.equal((await dispatch('/workspaces')).kind,'success');assert.match(lastFresh().header.title.content,/工作区/);
    assert.equal((await dispatch('/history b2')).kind,'success');const hcard=JSON.stringify(lastFresh());assert.match(hcard,/history-answer-12/);assert.doesNotMatch(hcard,/history-message-0/);
    assert.equal((await dispatch('/history')).kind,'success');assert.ok(lastFresh().elements.some(e=>e.actions?.some(a=>a.value?.kind==='history-pick')));
    const fresh=id=>tr.outbox().find(r=>r.kind==='card'&&r.messageId===id).card;
    const clicks=async(r,kind,opt)=>{const a=r.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind===kind);assert.ok(a,'button '+kind);await bridge.handleCardAction({chatId:'chat-a',messageId:r.messageId,operatorOpenId:'u',value:{...a.value},...(opt!==undefined?{option:opt}:{})});await wait();};
    const fromHistory=tr.outbox().find(r=>r.kind==='card'&&r.card.header.title.content.includes('历史')&&JSON.stringify(r.card).includes('history-answer-12'));
    // Explicit continue is never invoked by viewing history. Assert this before
    // checking the original refusal path too (the fixture has no saved agent).
    assert.equal(map.get('chat-a'),'a1'); assert.deepEqual(resumed,[]);

    assert.ok(fromHistory.card.elements.some(e=>e.actions?.some(a=>a.value?.kind==='history-page')),'has older messages');
    await clicks(fromHistory,'history-page');assert.equal(tr.outbox().filter(r=>r.kind==='patch').at(-1).messageId,fromHistory.messageId);
    const older=JSON.stringify(tr.outbox().findLast(r=>r.kind==='patch').card);assert.ok(older.includes('history-message-10'));assert.ok(older.includes('history-message-11'));assert.ok(older.includes('history-answer-10'));assert.ok(!older.includes('history-message-12'));
    const oldValue=fromHistory.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='history-page')?.value;
    await bridge.handleCardAction({chatId:'chat-a',messageId:fromHistory.messageId,operatorOpenId:'u',value:{...oldValue}});await wait();
    assert.equal(map.get('chat-a'),'a1');assert.equal(tr.outbox().at(-1).kind,'text');
    const work=await dispatch('/workspaces');assert.equal(work.kind,'success');
    const ws=tr.outbox().findLast(r=>r.kind==='card'&&r.card.header.title.content==='🗂 工作区');
    const opener=ws.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='workspace-enter');
    await bridge.handleCardAction({chatId:'other-chat',messageId:ws.messageId,operatorOpenId:'u',value:{...opener.value}});await wait();assert.equal(map.get('chat-a'),'a1');
    const workOpener=ws.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='workspace-enter').value;
    await clicks(ws,'workspace-enter');const firstView=tr.outbox().findLast(r=>r.kind==='card'&&r.messageId!==ws.messageId);assert.ok(firstView.card.header.title.content.includes('Alpha'));
    assert.ok(JSON.stringify(firstView.card).includes('b2'));assert.equal(map.get('chat-a'),'a1');
    assert.equal(map.get('chat-a'),'a1');assert.deepEqual(resumed,[]);
    const onlyArchive=tr.outbox().findLast(r=>r.kind==='card');await dispatch('/history archive');const archivedView=tr.outbox().at(-1).card;assert.ok(JSON.stringify(archivedView).includes('ARCHIVED-HISTORY'));assert.ok(JSON.stringify(tr.outbox().at(-1).card).includes('ARCHIVED-HISTORY'));assert.ok(!JSON.stringify(tr.outbox().findLast(r=>r.kind==='card').card).includes('history-continue'));await dispatch('/history b2');assert.ok(!JSON.stringify(tr.outbox().findLast(r=>r.kind==='card').card).includes('ARCHIVED-HISTORY'));assert.equal(map.get('chat-a'),'a1');assert.deepEqual(resumed,[]);
    await dispatch('/history');await clicks(tr.outbox().findLast(r=>r.kind==='card'&&r.card.header.title.content==='📖 会话历史'),'history-pick','b2');const only=tr.outbox().findLast(r=>r.kind==='card');assert.ok(JSON.stringify(only.card).includes('history-answer-12'));assert.equal(map.get('chat-a'),'a1');
    await dispatch('/history');await clicks(tr.outbox().findLast(r=>r.kind==='card'&&r.card.header.title.content.includes('历史')),'history-pick','b2');assert.ok(JSON.stringify(tr.outbox().findLast(r=>r.kind==='card').card).includes('history-answer-12'));
    assert.equal(map.get('chat-a'),'a1');
    assert.equal(map.get('chat-a'),'a1');assert.deepEqual(resumed,[]);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('chat-scoped history refuses unbound sessions without reading their logs or starting an agent',async()=>{
    const root=mkdtempSync(join(tmpdir(),'dsh-mobile-scope-'));const tr=new MemoryTransport({dir:root});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};
    try{
      const map=new SessionMap(join(root,'map.json'),undefined,quiet);map.set('mine','a1');let reads=0,resumed=0;
      const bridge=new Bridge({transport:tr,sessionMap:map,logger:quiet,sessionVisibility:'chat',allowedChats:['mine'],allowedUsers:['u'],defaultCwd:root,agentStore:{get:()=>undefined,resume:async(id)=>{resumed++;return {session:{id}};}},listSessions:async()=>[{sessionId:'a1',title:'Allowed',cwd:root},{sessionId:'b1',title:'Other',cwd:root}],readSession:async(id)=>{reads++;return {events:[{type:'assistant/message',data:{message:{content:[{type:'text',text:`PRIVATE-${id}`}]}}}]};},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
      const runtime=registerMobileSurface(bridge,tr);
      await bridge.handleCardAction({chatId:'mine',messageId:'mem-1',operatorOpenId:'intruder',value:{kind:'mobile-live'}});await wait();assert.equal(tr.outbox().length,0);
      await bridge.handleCardAction({chatId:'other',messageId:'mem-1',operatorOpenId:'u',value:{kind:'mobile-live'}});await wait();assert.equal(tr.outbox().length,0);
      await runtime.history('mine','b1');assert.equal(tr.outbox().at(-1).text,'当前飞书聊天无权访问这个会话。');assert.equal(reads,0);assert.equal(resumed,0);
      await runtime.history('mine','a1');assert.ok(JSON.stringify(tr.outbox().at(-1).card).includes('PRIVATE-a1'));assert.equal(reads,1);assert.equal(resumed,0);
      await bridge.dispose();
    }finally{rmSync(root,{recursive:true,force:true});}
});