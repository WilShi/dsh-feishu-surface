import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bridge} from '../src/bridge.js';
import {SessionMap} from '../src/session-map.js';
import {MemoryTransport} from '../src/memory-transport.js';
import {StreamingCardManager} from '../src/cards/streaming.js';
import {registerMobileSurface} from '../src/mobile-runtime.js';
import {setActiveLocale} from '../src/i18n/index.js';
const quiet={info(){},debug(){},warn(){},error(){}};
const pause=()=>new Promise(resolve=>setTimeout(resolve,50));
const find=(rec,kind)=>(rec?.card?.elements??[]).flatMap(e=>e.actions??[]).find(a=>a.value?.kind===kind);
test('reply navigation and the normal chat queue work without slash commands or extra followups',async()=>{
    setActiveLocale('zh-CN');const root=mkdtempSync(join(tmpdir(),'mobile-entry-running-'));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};
    try{
        const map=new SessionMap(join(root,'map.json'));map.set('chat','existing');const stream=new StreamingCardManager(tr,{throttleMs:0,logger:quiet});let cancels=0,followups=0;
        const agent={status:'running',inbox:{push(){}},followup(){followups++;},async cancel(){cancels++;}};
        const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,cards:stream,defaultCwd:root,onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{},agentStore:{get:id=>id==='existing'?agent:undefined},listSessions:async()=>[]});
        registerMobileSurface(bridge,tr);await bridge.streaming.beginTurn('chat','trigger-1','任务进行中');const working=tr.outbox().at(-1);
        // The optional follow-up control is independent from stop and cannot interrupt a running conversation.
        assert.equal(find(working,'stop').text.content,'⏹ 停止回复');const open=find(working,'mobile-open');assert.equal(open.text.content,'🧭 导航');assert.ok(open);assert.ok(find(working,'stop'));await bridge.handleCardAction({chatId:'chat',messageId:working.messageId,operatorOpenId:'u',value:{...open.value}});assert.ok(find(tr.outbox().at(-1),'workspace-browser'));assert.equal(cancels,0);assert.equal(followups,0);
        await bridge.streaming.handleEvent('existing',{type:'assistant/message',data:{message:{content:[{type:'text',text:'这是本轮回答'}]}}});await bridge.streaming.handleEvent('existing',{type:'turn/end',data:{reason:{kind:'completed'}}});bridge.streaming.syncCard('chat');await pause();
        assert.equal(bridge.streaming.state('chat')?.status,'done');const result=tr.outbox().findLast(r=>r.messageId===working.messageId);assert.ok(find(result,'panel'));assert.equal(find(result,'panel').text.content,'🧭 导航');assert.equal(find(result,'retry').text.content,'🔁 重试');assert.equal(find(result,'stop'),undefined);
        // This is the original panel action, not another button handled by the mobile wrapper.
        await bridge.handleCardAction({chatId:'chat',messageId:working.messageId,operatorOpenId:'u',value:{...find(result,'panel').value}});await pause();
        assert.ok(find(tr.outbox().findLast(r=>r.kind==='card'),'workspace-browser'));assert.equal(map.get('chat'),'existing');assert.equal(followups,0);assert.equal(cancels,0);await tr.handler({chatId:'chat',type:'text',text:'普通消息',messageId:'next',chatType:'p2p',senderOpenId:'u',mentions:[]});await pause();assert.equal(followups,0);assert.ok(tr.outbox().some(r=>r.kind==='card'&&r.messageId===working.messageId));await bridge.dispose();
    }finally{rmSync(root,{recursive:true,force:true});}
});