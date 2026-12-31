import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge} from '../src/bridge.js';
import {SessionMap} from '../src/session-map.js';
import {MemoryTransport} from '../src/memory-transport.js';
import {StreamingCardManager} from '../src/cards/streaming.js';
import {SurfaceStateStore} from '../src/surface-state.js';
import {registerMobileSurface} from '../src/mobile-runtime.js';
import {createTranslator,setActiveLocale} from '../src/i18n/index.js';
const quiet={info(){},debug(){},warn(){},error(){}};
const pause=()=>new Promise(resolve=>setTimeout(resolve,55));
const find=(record,kind)=>record?.card?.elements?.flatMap(e=>e.actions??[]).find(a=>a.value?.kind===kind);
test('new guide is shown on a substantive native completion, retired after an actual click and persisted across restart',async()=>{
    setActiveLocale('en-US');assert.equal(createTranslator('en-US')('card.button.panel'),'🧭 Navigation');setActiveLocale('zh-CN');assert.equal(createTranslator('zh-CN')('card.button.panel'),'🧭 导航');
    const root=mkdtempSync(join(tmpdir(),'mobile-guide-'));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};
    try{
        const map=new SessionMap(join(root,'map.json'));map.set('chat','session');const state=new SurfaceStateStore(join(root,'surface.json'));await state.persist({mobile:{workspaces:{chat:'w'}},panel:{latest:[],roots:[],views:[]},kept:'preserved'});
        const cards=new StreamingCardManager(tr,{throttleMs:0,logger:quiet});let calls=0;const agent={status:'running',inbox:{push(){}},followup(){calls++;},async cancel(){}};
        const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,cards,defaultCwd:root,agentStore:{get:()=>agent},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{},surfaceState:state,listSessions:async()=>[]});registerMobileSurface(bridge,tr);
        await bridge.streaming.beginTurn('chat','user1','普通对话');
        await bridge.streaming.handleEvent('session',{type:'turn/end',data:{reason:{kind:'completed'}}});await pause();
        assert.equal(tr.outbox().filter(r=>r.kind==='card'&&JSON.stringify(r.card).includes('workspace-browser')).length,0,'empty failed or incomplete turn does not show a guide');
        await bridge.streaming.beginTurn('chat','user2','普通对话');await bridge.streaming.handleEvent('session',{type:'assistant/message',data:{message:{content:[{type:'text',text:'回答'}]}}});await bridge.streaming.handleEvent('session',{type:'turn/end',data:{reason:{kind:'completed'}}});await pause();
        const guide=tr.outbox().find(r=>r.kind==='card'&&r.card.elements.some(e=>e.actions?.some(a=>a.value?.kind==='workspace-browser')));assert.ok(guide,'new completed answer gets one direct guide');
        assert.deepEqual(state.load().panel,{latest:[],roots:[],views:[]});assert.equal(state.load().kept,'preserved');assert.deepEqual(state.load().mobile.workspaces,{chat:'w'});assert.deepEqual(state.load().mobile.guide?.seen??[], [], 'delivery alone does not count as use');
        const guideToken=guide.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='workspace-browser').value;assert.equal(guideToken.guide,true);
        const oldToken=guideToken;const runtime=bridge.mobileRuntime;await bridge.handleCardAction({chatId:'chat',messageId:guide.messageId,operatorOpenId:'u',value:{...oldToken}});await pause();assert.equal(tr.outbox().at(-1).card.header.title.content,'🗂 工作区');assert.ok(find(tr.outbox().at(-1),'workspace-search'));assert.deepEqual(state.load().mobile.guide.seen,['chat']);assert.equal(runtime.scope({chatId:'other',messageId:guide.messageId,value:oldToken}),undefined);
        await bridge.dispose();assert.equal(await bridge.handleCardAction({chatId:'chat',messageId:guide.messageId,operatorOpenId:'u',value:{...oldToken}}),undefined,'restarted card is stale');
    }finally{rmSync(root,{recursive:true,force:true});}
});
