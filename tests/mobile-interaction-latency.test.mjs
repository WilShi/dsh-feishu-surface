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
const action=(rec,kind)=>rec.card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind===kind);
test('session list renders from lightweight rows and still denies viewing a forbidden record',async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-card-fast-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};
    try{
        setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('private-chat','s1');let coldTitleFolds=0,resumed=0,checks=0;
        const rows=[{sessionId:'s1',title:'First saved',cwd:root},{sessionId:'s2',cwd:root},{sessionId:'s3',title:'另一聊天',cwd:'/other'}];
        const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),sessionVisibility:'chat',listSessions:async()=>{checks++;return rows;},agentStore:{get:()=>undefined,resume:async id=>{resumed++;return {session:{id}};}},getWorkspaceRegistry:()=>({list:()=>[{id:'w',path:root,title:'Root'}]}),onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
        bridge.loadSessions=async (_chat,archived,scope,query,list=()=>{coldTitleFolds++;return rows;})=>scope==='chat'?rows.filter(r=>r.sessionId==='s1'||r.sessionId==='s2').filter(r=>!query||r.title?.toLowerCase().includes(query.toLowerCase())):(scope==='all'?rows:rows.filter(r=>r.cwd===root));
        const runtime=registerMobileSurface(bridge,tr);await runtime.sessions('private-chat');assert.equal(coldTitleFolds,0);assert.match(JSON.stringify(tr.outbox().at(-1).card),/First saved/);assert.doesNotMatch(JSON.stringify(tr.outbox().at(-1).card),/另一聊天/);assert.equal(checks,1,'listing reads the allowed scope via its light metadata path');assert.equal(resumed,0);
        await runtime.detail('private-chat','s3');assert.equal(resumed,0);assert.equal(tr.outbox().at(-1).kind,'text');
    } finally{rmSync(root,{recursive:true,force:true});}
});
test('a workspace switch persists the directory and route together and rejects write failures',async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-card-tx-')));
    try{
        const wd=join(root,'working');await import('node:fs/promises').then(fs=>fs.mkdir(wd));
        setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));await map.setCwd('chat',wd);const old=map.get('chat');const origPersist=map.persist.bind(map);let writes=0;map.persist=()=>{writes++;return origPersist();};
        const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{},getWorkspaceRegistry:()=>({get:id=>id==='ws-root'?{id,path:root,title:'目的工作区',status:async()=>'ok'}:undefined}),agentStore:{get:()=>undefined}});const mobile=registerMobileSurface(bridge,tr);
        await mobile.switchWorkspace('chat',root,'ws-root');assert.equal(writes,1);assert.notEqual(map.get('chat'),old);assert.equal(JSON.parse(await (await import('node:fs/promises')).readFile(join(root,'map.json'),'utf8')).entries.chat,map.get('chat'));assert.equal(tr.outbox().at(-1).card.header.template,'blue');
        await mobile.switchWorkspace('chat','/missing-directory','ws-missing');assert.equal(writes,1);const mapCheck=new SessionMap(join(root,'map.json'));await mapCheck.load();assert.equal(mapCheck.get('chat'),map.get('chat'));assert.equal(mapCheck.cwdFor('chat'),root);assert.ok(!map.get('chat').includes('undefined'));
    } finally{rmSync(root,{recursive:true,force:true});}
});
test('workspace detail and sessions render without waiting for session setup',async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-card-views-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();tr.timer?.unref?.();tr.stop=async()=>{};
    try{
        setActiveLocale('zh-CN');let folds=0;const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');let release;const gate=new Promise(ok=>{release=ok;});const rows=[{sessionId:'s1',title:'当前',cwd:root},{sessionId:'s2',cwd:root}];
        const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>rows,agentStore:{get:()=>undefined},getWorkspaceRegistry:()=>({get:()=>({id:'w',path:root,title:'工作区',status:async()=>{await gate;return 'missing-dir';}}),list:()=>[]}),onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
        bridge.loadSessions=async (_chat,a,scope,query,list=()=>{folds++;return rows;})=>list();const rt=registerMobileSurface(bridge,tr);
        try{await Promise.all([rt.sessions('chat'),rt.workspace('chat',root,'w')]);assert.equal(folds,0,'list and open resolve without waiting for the workspace status check');assert.equal(tr.outbox().filter(r=>r.kind==='card').length,2);assert.ok(tr.outbox().some(r=>r.card.elements.some(e=>e.actions?.some(a=>a.value?.kind==='session-open'))));assert.ok(tr.outbox().some(r=>r.card.elements.some(e=>e.actions?.some(a=>a.value?.kind==='session-switch'))),'workspace exposes its rows before status completes');assert.equal(tr.outbox().length,2);}finally{release();}
    } finally{rmSync(root,{recursive:true,force:true});}
});

import {listSessions} from '../src/session-query.js';
test('native metadata index returns IDs without a cold fold, then a later title lookup fills in names',async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-index-')));let release;const gate=new Promise(ok=>release=ok);let calls=0;
    try{
        const records=[{header:{id:'one',cwd:root,createdAt:3},live:false,persisted:true},{header:{id:'two',cwd:root,createdAt:2},live:false,persisted:true}];
        const projections={getProjectionsFromCache:header=>header.id==='one'?{values:{title:'已有标题'}}:undefined};
        const ctx={get:key=>key==='sessionQuery'?{listSessions:async()=>records,readTitleSnapshots:async(ids)=>{calls++;await gate;return ids.map(id=>({status:'fulfilled',sessionId:id,value:{title:{title:'新标题'}}}));}}:key==='sessionProjections'?projections:undefined,on(){},logger:quiet};
        const [first,duplicate]=await Promise.all([listSessions(ctx,{includeTitles:false}),listSessions(ctx,{includeTitles:false})]);assert.equal(calls,0);assert.deepEqual(first.map(r=>r.title),[undefined,undefined]);assert.ok(duplicate.length===2);
        const cachedOnly=await listSessions(ctx,{includeTitles:false,includeCachedTitles:true});assert.equal(calls,0);assert.deepEqual(cachedOnly.map(r=>r.title),['已有标题',undefined]);
        const titled=listSessions(ctx);release();await titled;assert.equal(calls,1);const final=await listSessions(ctx);assert.deepEqual(final.map(r=>r.title),['已有标题','新标题']);
        const warmCached=await listSessions(ctx,{includeTitles:false,includeCachedTitles:true});assert.equal(calls,1);assert.deepEqual(warmCached.map(r=>r.title),['已有标题','新标题']);
    }finally{release?.();rmSync(root,{recursive:true,force:true});}
});
test('session management asks listSessions for display titles instead of the metadata-only picker', async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-session-titled-')));const tr=new MemoryTransport({dir:root,pollIntervalMs:60000});await tr.start();
 try{
  setActiveLocale('zh-CN');const map=new SessionMap(join(root,'map.json'));map.set('chat','s1');
  const fullRows=[{sessionId:'s1',title:'真正的会话显示名',cwd:root}],lightRows=[{sessionId:'s1',cwd:root}];let full=0,light=0;
  const bridge=new Bridge({allowAll:true,transport:tr,sessionMap:map,logger:quiet,defaultCwd:root,cards:new StreamingCardManager(tr,{logger:quiet}),listSessions:async()=>{full++;return fullRows;},listSessionsForPicker:async()=>{light++;return lightRows;},agentStore:{get:()=>undefined},onSessionEvent:()=>()=>{},onAssistantStream:()=>()=>{}});
  const rt=registerMobileSurface(bridge,tr);await rt.sessions('chat');
  assert.equal(full,1,'session management opts into the full-title list');assert.equal(light,0,'it must not use the picker metadata-only path');
  const button=tr.outbox().at(-1).card.elements.flatMap(e=>e.actions??[]).find(a=>a.value?.kind==='session-switch');
  assert.equal(button.text.content,'✓ 真正的会话显示名','button label is the current-marker + display name, not the UUID');
 }finally{await tr.stop();rmSync(root,{recursive:true,force:true});}
});
