import test from 'node:test';
import assert from 'node:assert/strict';
import { MobileProgress } from '../src/telemetry.js';
import { formatLifespan, liveProgress } from '../src/mobile-live.js';
import { MobilePrompt } from '../src/mobile-phone.js';
import { splitMessages } from '../src/workspace-actions.js';
import { setActiveLocale } from '../src/i18n/index.js';
import { Bridge } from '../src/bridge.js';
import { SessionMap } from '../src/session-map.js';
import { MemoryTransport } from '../src/memory-transport.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerMobileSurface } from '../src/mobile-runtime.js';
const quiet={info(){},debug(){},warn(){},error(){}};
const pause=(ms=50)=>new Promise(resolve=>setTimeout(resolve,ms));


test('progress reports observed phases without inventing steps or advancing on failure',()=>{
    setActiveLocale('zh-CN'); let now=0, synced=0;const clock={now:()=>now,visible:()=>true,render:()=>{synced++;},beat:60000}; const monitor=new MobileProgress(clock);
    monitor.event('c',{type:'turn/start'});assert.equal(monitor.state('c').current,'正在理解任务');const initial=monitor.state('c');monitor.event('c',{type:'tool/result',data:{callId:'unrelated'}});assert.deepEqual(monitor.state('c'),initial);assert.equal(synced,1);
    monitor.event('c',{type:'tool/call',data:{callId:'a',name:'Read'}});assert.equal(monitor.state('c').current,'正在运行工具：Read');
    now=2300;monitor.event('c',{type:'tool/result',data:{callId:'a'}});assert.deepEqual(monitor.state('c'),{current:'正在运行工具：Read',steps:1,elapsed:'2s'});
    monitor.event('c',{type:'assistant/message'});assert.equal(monitor.state('c').current,'正在生成回答');
    monitor.event('c',{type:'turn/end'});assert.equal(monitor.state('c'),undefined);assert.equal(synced,4);monitor.dispose();
});
test('missing progress stays working, elapsed time is stable and unknown tool data never claims completion',()=>{
    setActiveLocale('zh-CN'); assert.equal(formatLifespan(NaN),'0s');assert.equal(formatLifespan(65999),'1m 5s');
    const snap={rows:[{kind:'tool',name:'Read',status:'running'}],startedAt:1000};assert.deepEqual(liveProgress(snap,65000),{label:'正在运行 Read',completed:0,elapsed:'1m 4s'});
    assert.equal(liveProgress({rows:[{kind:'tool',status:'done'}],startedAt:1000},65000).completed,1);
    assert.equal(liveProgress({rows:[]},1000).completed,0);
});
test('text follow-up does not consume commands, blank input is discarded, and cancel restores the chat to the assistant',()=>{
    const prompts=new MobilePrompt();prompts.ask('c','workspace-add');assert.equal(prompts.take('c','/help'),undefined);assert.equal(prompts.pending('c')?.kind,'workspace-add');
    prompts.ask('c','workspace-add');assert.deepEqual(prompts.take('c','  '),{chatId:'c',kind:'workspace-add',meta:{},value:''});assert.equal(prompts.pending('c'),undefined);prompts.ask('c','do-not-keep');prompts.cancel('c');assert.equal(prompts.pending('c'),undefined);
});
test('history pages are newest-first, three chronological messages each, with aligned window and bounds',()=>{
    const rows=Array.from({length:10},(_,i)=>i);const p0=splitMessages(rows,0,3);assert.deepEqual(p0.messages,[7,8,9]);assert.equal(p0.pageCount,4);
    const p1=splitMessages(rows,1,3);assert.deepEqual(p1.messages,[4,5,6]);const pLast=splitMessages(rows,999,3);assert.equal(pLast.page,3);assert.deepEqual(pLast.messages,[0]);assert.deepEqual(splitMessages(rows,2,3).messages,[1,2,3]);
});

