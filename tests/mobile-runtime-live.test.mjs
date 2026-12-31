import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge} from '../src/bridge.js';
import {SessionMap} from '../src/session-map.js';
import {MemoryTransport} from '../src/memory-transport.js';
import {registerMobileSurface} from '../src/mobile-runtime.js';
import {setActiveLocale} from '../src/i18n/index.js';
const quiet={info(){},debug(){},warn(){},error(){}};
const pause=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
test('progress is a scoped update of native state and releases subscriptions',async()=>{
setActiveLocale('zh-CN');const root=mkdtempSync(join(tmpdir(),'dsh-live-test-'));
try{
const tr=new MemoryTransport({dir:root});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};
const map=new SessionMap(join(root,'session.json'));map.set('chat-a','a1');
const agent={status:'running'};let subs=0,closes=0;
const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,agentStore:{get:id=>id==='a1'?agent:undefined},onSessionEvent:()=>{subs++;return ()=>{closes++;};},onAssistantStream:()=>()=>{},readSession:async()=>({events:[]}),listSessions:async()=>[]});
registerMobileSurface(bridge,tr);const runtime=bridge.mobileRuntime;
await runtime.showLive('chat-a');const id=tr.outbox().at(-1).messageId;
assert.equal(tr.outbox().at(-1).card.elements.length,3);
const btn=tr.outbox().at(-1).card.elements.flatMap(x=>x.actions??[]).find(x=>x.value?.kind==='mobile-live-stop');assert.ok(btn,'stop button');
const initialRefresh=tr.outbox().at(-1).card.elements.flatMap(x=>x.actions??[]).find(x=>x.value?.kind==='mobile-live-progress');assert.ok(initialRefresh,'initial progress view has a refresh action');
await runtime.showLive('chat-a',id);assert.equal(tr.outbox().at(-1).kind,'patch');assert.equal(tr.outbox().at(-1).card.elements.length,3);assert.equal(subs,1);
bridge.streaming.cardStates.set('chat-a',{title:'T',content:'real draft',rows:[{kind:'tool',status:'running',name:'Read'}],status:'working'});
const liveCard=tr.outbox().at(-1).card;const pro=liveCard.elements.flatMap(x=>x.actions??[]).find(x=>x.value.kind==='mobile-live-progress');assert.ok(pro,'existing progress view has a refresh action');
await runtime.action({chatId:'chat-a',messageId:id,operatorOpenId:'u',value:{...pro.value}});
assert.equal(tr.outbox().at(-1).kind,'patch');assert.equal(runtime.scope({chatId:'chat-a',messageId:id,value:pro.value}),undefined,'old token retired');
assert.ok(pro.value.token);
assert.ok(JSON.stringify(tr.outbox().at(-1).card).includes('real draft'));
assert.ok(JSON.stringify(tr.outbox().at(-1).card).includes('正在运行 Read'));
await bridge.dispose();assert.ok(closes>0);
}finally{rmSync(root,{recursive:true,force:true});}
});
