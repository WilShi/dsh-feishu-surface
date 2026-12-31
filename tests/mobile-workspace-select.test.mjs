import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge} from '../src/bridge.js';
import {SessionMap} from '../src/session-map.js';
import {MemoryTransport} from '../src/memory-transport.js';
import {StreamingCardManager} from '../src/cards/streaming.js';
import {registerMobileSurface,MOBILE_KINDS} from '../src/mobile-runtime.js';
import {setActiveLocale} from '../src/i18n/index.js';
const quiet={info(){},debug(){},warn(){},error(){}};
test('mobile dispatch includes search prompt and history retry actions',()=>{assert.ok(MOBILE_KINDS.has('session-search'));assert.ok(MOBILE_KINDS.has('history-retry'));});
test('workspace detail dropdowns use the chosen session, not the workspace metadata id', async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-workspace-select-')));
 const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();
 try{
  setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
  const rows=[{sessionId:'s1',title:'Current session',cwd:root},{sessionId:'s2',title:'Saved session',cwd:root}];
  let reads=0;
  const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,readSession:async id=>{reads++;return {events:[]};},agentStore:{get:()=>undefined},getWorkspaceRegistry:()=>({get:()=>({id:'ws-id',path:root,title:'Workspace',status:async()=> 'ok'}),list:()=>[{id:'ws-id',path:root,title:'Workspace'}]}),onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
  bridge.loadSessions=async(_c,_a,_scope,_q,list=()=>rows)=>list();
  const rt=registerMobileSurface(bridge,tr);await rt.workspace('chat',root,'ws-id');
  const rec=tr.outbox().at(-1);assert.equal(rec.kind,'card');
  const view=rec.card.elements.flatMap(e=>e.actions??[]).find(a=>a.tag==='select_static'&&a.value?.kind==='session-open');
  assert.ok(view,'workspace detail exposes the view selector');
  await rt.workspaces('chat');const workspaceLabels=JSON.stringify(tr.outbox().at(-1).card);assert.match(workspaceLabels,/☆ 收藏此工作区/);assert.doesNotMatch(workspaceLabels,/收藏当前工作区/);
  const before=tr.outbox().length;
  await rt.action({chatId:'chat',messageId:rec.messageId,value:{...view.value},option:'s2'});
  const sent=tr.outbox().slice(before);assert.equal(sent.length,1);assert.equal(sent[0].kind,'card','the selected session must open its detail card, not an unavailable notice');
  assert.match(JSON.stringify(sent[0].card),/Saved session/);assert.equal(reads,1,'detail reads the chosen session');
  await rt.history('chat','s2',0);const hist=tr.outbox().at(-1).card;const histKinds=hist.elements.flatMap(e=>e.actions??[]).map(a=>a.value?.kind);assert.ok(histKinds.includes('session-browser')&&histKinds.includes('mobile-open'),'successful history keeps card-only navigation');
 }finally{await tr.stop();rmSync(root,{recursive:true,force:true});}
});
test('session list uses display-name buttons that switch directly (no view/history/id rows)', async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-session-switch-button-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();
 try{
  setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
  const rows=[{sessionId:'s1',title:'Current session',cwd:root},{sessionId:'s2',title:'Saved session',cwd:root},{sessionId:'s3',title:'',cwd:root},{sessionId:'sub',title:'',origin:'subagent',cwd:root}];
  const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,readSession:async()=>({events:[]}),agentStore:{get:()=>undefined},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
  const rt=registerMobileSurface(bridge,tr);await rt.sessions('chat');
  const rec=tr.outbox().at(-1),json=JSON.stringify(rec.card),btns=rec.card.elements.flatMap(e=>e.actions??[]).filter(a=>a.tag==='button'&&a.value?.kind==='session-switch');
  assert.equal(btns.length,3,'subagent task sessions are filtered before pagination');
  const button=btns.find(a=>a.text.content==='Saved session');assert.ok(button,'session title is exactly the button label (no 查看 prefix)');
  assert.equal(button.value.snapshot?.id,'s2');assert.doesNotMatch(JSON.stringify(button.value),/\[object Object\]/);
  assert.ok(btns.some(a=>a.text.content==='✓ Current session'),'current session is marked, still a switch button');
  assert.ok(btns.some(a=>a.text.content==='（未命名）'),'untitled session gets a short human fallback, never its UUID');
  assert.equal(rec.card.elements.flatMap(e=>e.actions??[]).filter(a=>['session-open','history-browse'].includes(a.value?.kind)).length,0,'old view/history per-row actions are gone');
  const visible=rec.card.elements.flatMap(e=>e.tag==='action'?e.actions.flatMap(a=>a.text?.content??[]):[...(e.elements??[]).flatMap(x=>x.content??[]),...(e.content?[e.content]:[])]).join('\n');
  assert.doesNotMatch(visible,/s1|s2|s3|\/Users\//,'no session UUID or cwd notes in rendered text');
  let called=null;bridge.resumeSession=async(chat,id,cwd)=>{called=[chat,id,cwd];map.set(chat,id);return {kind:'success',text:'已切换'};};
  const before=tr.outbox().length;await rt.action({chatId:'chat',messageId:rec.messageId,value:button.value});
  const sent=tr.outbox().slice(before);assert.equal(sent.length,1);assert.equal(sent[0].kind,'card');assert.deepEqual(called,['chat','s2',root]);assert.equal(map.get('chat'),'s2');
  const nAfterSwitch=tr.outbox().length;await rt.subscribe('chat','s2');assert.deepEqual(called,['chat','s2',root],'clicking the current session does not resume again');assert.equal(tr.outbox().length,nAfterSwitch+1,'it simply returns home');
 }finally{await tr.stop();rmSync(root,{recursive:true,force:true});}
});
test('search prompt consumes a pending text reply once even while an agent entry exists', async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-search-pending-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();
 try{
  setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
  const rows=[{sessionId:'s1',title:'Current session',cwd:root},{sessionId:'s2',title:'Saved session',cwd:root},{sessionId:'s3',title:'Another session',cwd:root}];
  const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,readSession:async()=>({events:[]}),agentStore:{get:()=>({status:'running'})},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
  const rt=registerMobileSurface(bridge,tr);await rt.sessions('chat');
  const rec=tr.outbox().at(-1);const search=rec.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='session-search');
  assert.ok(search,'sessions card has the search action');
  await bridge.handleCardAction({chatId:'chat',messageId:rec.messageId,operatorOpenId:'u',value:{...search.value}});
  assert.equal(rt.inputs.has('chat'),true,'search action asks for text input');
  const before=tr.outbox().length;const inbound={messageId:'search-reply-1',chatId:'chat',chatType:'p2p',senderOpenId:'u',text:'Saved session',type:'text',mentions:[]};
  await bridge.handleMessageNow(inbound);const sent=tr.outbox().slice(before);
  assert.equal(sent.length,1,'pending reply produces its search result');assert.equal(sent[0].kind,'card');
  const text=JSON.stringify(sent[0].card);assert.match(text,/Saved session/);assert.doesNotMatch(text,/Current session/);assert.equal(rt.inputs.has('chat'),false);
  const count=tr.outbox().length;await bridge.handleMessageNow({...inbound});assert.equal(tr.outbox().length,count,'a replayed Feishu event does not run the accepted reply twice');
 }finally{await tr.stop();rmSync(root,{recursive:true,force:true});}
});
test('mobile card home button with a runtime token reaches the mobile runtime, not the streaming-only path', async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-mobile-home-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();
 try{
  setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
  const rows=[{sessionId:'s1',title:'Current session',cwd:root}];
  const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,readSession:async()=>({events:[]}),agentStore:{get:()=>undefined},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
  const rt=registerMobileSurface(bridge,tr);await rt.workspaces('chat');
  const rec=tr.outbox().at(-1);const home=rec.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='mobile-open');
  assert.ok(home,'workspace card has a home button');assert.ok(home.value.token,'runtime-put card carries a token');assert.equal(home.value.mobileOrigin,undefined);
  const before=tr.outbox().length;await bridge.handleCardAction({chatId:'chat',messageId:rec.messageId,operatorOpenId:'u',value:{...home.value}});
  const sent=tr.outbox().slice(before);assert.equal(sent.length,1,'home click is not silently dropped');assert.equal(sent[0].kind,'card');assert.match(sent[0].card.header.title.content,/DSH/);
 }finally{await tr.stop();rmSync(root,{recursive:true,force:true});}
});
test('history failure has a single retry link, and readable archived history is labelled and cannot continue', async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-history-fail-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();
 try{
  setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
  const rows=[{sessionId:'s1',title:'Current session',cwd:root},{sessionId:'s2',title:'Corrupt archive',cwd:root,archived:true},{sessionId:'s3',title:'Empty archive',cwd:root,archived:true}];
  const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,readSession:async id=>{if(id==='s2')throw Error('corrupt log');return {events:[]};},agentStore:{get:()=>undefined},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
  const rt=registerMobileSurface(bridge,tr);await rt.history('chat','s2',0);
  let card=tr.outbox().at(-1).card;let btns=card.elements.flatMap(e=>e.actions??[]).filter(a=>a.tag==='button');let retries=btns.filter(a=>String(a.text?.content).includes('刷新'));
  assert.equal(retries.length,1,'one retry action only');assert.ok(btns.some(a=>a.value?.kind==='session-browser'));assert.ok(btns.some(a=>a.value?.kind==='mobile-open'));
  await rt.history('chat','s3',0);card=tr.outbox().at(-1).card;assert.match(JSON.stringify(card),/已归档/);
  assert.equal(card.elements.flatMap(e=>e.actions??[]).some(a=>a.value?.kind==='history-continue'),false,'archived history offers no continue');
 }finally{await tr.stop();rmSync(root,{recursive:true,force:true});}
});