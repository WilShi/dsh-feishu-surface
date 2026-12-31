import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge} from '../src/bridge.js';
import {SessionMap} from '../src/session-map.js';
import {MemoryTransport} from '../src/memory-transport.js';
import {StreamingCardManager} from '../src/cards/streaming.js';
import {registerMobileSurface} from '../src/mobile-runtime.js';
import {setActiveLocale} from '../src/i18n/index.js';
const quiet={info(){},debug(){},warn(){},error(){}};
function rig(extra={}){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-idle-action-')));
 const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});
 setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
 const w={id:'w1',path:root,name:'Root',title:'Root',status:async()=> 'ok',setTitle:async name=>{w.title=name;}};
 const rows=[{sessionId:'s1',title:'Current',cwd:root},{sessionId:'s2',title:'Saved',cwd:root}];
 const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,readSession:async()=>({events:[]}),getWorkspaceRegistry:()=>({get:id=>id==='w1'?w:undefined,list:()=>[w],archivedSessionIds:new Set()}),onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{},...extra});
 const rt=registerMobileSurface(bridge,tr);return {root,tr,map,bridge,rt,w};
}
test('idle new conversation success remints the mapping and returns a fresh home card', async()=>{const g=rig({agentStore:{get:()=>undefined}});try{await g.tr.start();await g.map.setCwd('chat',g.root);await g.rt.newConversation('chat');assert.notEqual(g.map.get('chat'),'s1');assert.ok(g.map.get('chat'));assert.equal(g.map.cwdFor('chat'),g.root);assert.equal(g.tr.outbox().at(-1).kind,'card');assert.match(JSON.stringify(g.tr.outbox().at(-1).card),/新对话/);}finally{await g.tr.stop();rmSync(g.root,{recursive:true,force:true});}});
test('idle stop turn invokes agent.cancel with user semantics and keepInbox', async()=>{let calls=[];const ag={status:'running',cancel:async(...args)=>{calls.push(args);}};const g=rig({agentStore:{get:id=>id==='s1'?ag:undefined}});try{await g.tr.start();g.bridge.schedulePanelRefresh=()=>{};await g.rt.stopTurn('chat','s1');assert.equal(calls.length,1);assert.equal(calls[0][0].kind,'user');assert.equal(calls[0][1].keepInbox,true);}finally{await g.tr.stop();rmSync(g.root,{recursive:true,force:true});}});
test('idle saved-session switch reaches resume and rebinds the chat only after success', async()=>{const g=rig({agentStore:{get:()=>undefined}});try{await g.tr.start();let resumed=[];g.bridge.resumeSession=async(chat,id,cwd)=>{resumed.push([chat,id,cwd]);g.map.set(chat,id);return {kind:'success',text:'已切换'};};await g.rt.subscribe('chat','s2');assert.deepEqual(resumed,[['chat','s2',g.root]]);assert.equal(g.map.get('chat'),'s2');assert.match(JSON.stringify(g.tr.outbox().at(-1).card),/DSH/);}finally{await g.tr.stop();rmSync(g.root,{recursive:true,force:true});}});
test('idle workspace rename completes through pending text input', async()=>{const g=rig({agentStore:{get:()=>undefined}});try{await g.tr.start();await g.map.setCwd('chat',g.root);await g.rt.ask({chatId:'chat',messageId:'ask-ws'},{id:'w1'},'workspace-rename','name?');const inbound={messageId:'rename-reply-1',chatId:'chat',chatType:'p2p',senderOpenId:'u',text:'Renamed workspace',type:'text',mentions:[]};await g.bridge.handleMessageNow(inbound);assert.equal(g.w.title,'Renamed workspace');assert.equal(g.rt.inputs.has('chat'),false);}finally{await g.tr.stop();rmSync(g.root,{recursive:true,force:true});}});
