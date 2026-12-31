/** Feishu mobile navigation core. Reads never resume or rebind a session. */
import { basename } from 'node:path';
import { t } from './i18n/index.js';
import { buildMobileHistoryCard, mobileButton, mobileCard } from './cards/mobile.js';
import { buildWorkspaceDetailCard, stripAngleBrackets } from './cards/render.js';
import { listRegisteredWorkspaces, listWorkspaceDirectories } from './workspaces.js';
import { workspaceDirectoryStatus, workspaceMainDirectory } from './workspace-compat.js';
import { resolveDirectory } from './directory.js';
import { cardActionDeniedBy } from './interaction-routing.js';
import { sessionHistoryMessages } from './session-history.js';
import { normalizePath, sessionMatchesQuery, sessionPage } from './mobile-navigation.js';
import { liveProgress } from './mobile-live.js';
import { sessionDetailProjection } from './session-browser.js';
import { buildSessionDetailCard } from './cards/session-list.js';

const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&normalizePath(a)===normalizePath(b);
const plain=(text,max=100)=>String(text??'').replace(/[*_`~]/g,'').slice(0,max);
export const MOBILE_KINDS=new Set(['workspace-browser','m-workspaces','workspace-enter','m-workspace-edit','workspace-page','workspace-use','workspace-favorite-toggle','workspace-search','workspace-add','workspace-add-text','workspace-rename','workspace-rename-submit','workspace-remove','workspace-remove-confirm','session-browser','session-scope','session-page','session-open','session-history','history-latest','history-retry','history-browse','history-page','history-search','session-search','history-pick','session-switch','history-continue','mobile-open','mobile-new','mobile-live','mobile-live-progress','mobile-live-stop','mobile-input-submit','mobile-input-cancel']);
export const isMobileInput=(text)=>/^\/?(?:history|历史|sessions|会话|workspaces|工作区)(?:\s|$)/i.test(String(text??'').trim());

/** Install after the original Bridge has constructed its controllers. */
export function registerMobileSurface(bridge,transport) {
    if(bridge.mobileRuntime) return bridge.mobileRuntime;
    const originalMessage=transport.handler, originalAction=transport.actionHandler;
    const runtime=new MobileRuntime(bridge,transport); bridge.mobileRuntime=runtime; runtime.runtime=runtime; runtime.register();
    transport.onMessage((message)=>{
        if(message.unsupportedType===undefined && !message.attachments?.length) {
            void bridge.handleMessage(message).catch(e=>bridge.options.logger.error(`mobile message failed: ${String(e)}`)); return;
        }
        originalMessage?.(message);
    });
    transport.onCardAction((action)=>{
        void bridge.handleCardAction(action).catch(e=>bridge.options.logger.error(`mobile card failed: ${String(e)}`));
    });
    // Reserve the read-only history command; the original /sessions and
    // /workspaces panels remain available under /sessions-dashboard and
    // /workspaces-dashboard, while their primary routes use this mobile core.
    const originalCommands=new Map();
    for(const name of ['history','sessions','workspaces']) { const existing=bridge.commands.find(name); if(existing) originalCommands.set(name,existing); }
    for(const [name,command] of originalCommands) {bridge.commands.register({...command,name:name+'-dashboard'});}
    for(const name of ['history','workspaces']) bridge.constructor.ALLOWED_WHILE_WORKING.add(name);
    for(const [name,route] of Object.entries({history:(chatId,arg)=>runtime.historySelect(chatId,arg??''),sessions:(chatId)=>runtime.sessions(chatId),workspaces:(chatId,arg)=>runtime.commandWorkspace(chatId,arg)})) {
        bridge.commands.register({name,description:t('mobile.command.'+name),handler:async({chatId,rawInput})=>{await route(chatId,(rawInput??'').trim());return {kind:'success',text:''};}});
    }
    const oldHandle=bridge.handleClaimedMessage.bind(bridge);
    bridge.handleClaimedMessage=async(message)=>{
        if(!bridge.mobileRuntime.inputs.has(String(message.chatId))) return oldHandle(message);
        // handleMessageNow already claimed this message. Release that one claim
        // before runtime.message consumes the pending input and claims it again.
        bridge.dedup.release(message.messageId);
        return runtime.message(message);
    };
    // Ordinary responses already offer an action row. Make its existing panel button open mobile navigation as well.
    const originalReply=bridge.replyCommandResult.bind(bridge);
    bridge.replyCommandResult=async(chatId,result)=>result?.kind==='success'&&!result.text ? undefined : originalReply(chatId,result);
    const dispose=bridge.dispose.bind(bridge); bridge.dispose=async()=>{ runtime.dispose(); await dispose(); };
    return runtime;
}

class MobileRuntime {
    constructor(bridge,transport) {
        this.bridge=bridge;this.transport=transport;this.options=bridge.options;this.logger=bridge.options.logger;
        this.views=new Map();this.tokens=new Map();this.selected=new Map();this.reads=new Map();this.inputs=new Map();this.lived=new Map();this.syncing=new Map();this.guides=new Set();this.guideSeen=new Set();
        const saved=this.options.surfaceState?.load?.()?.mobile;
        for(const [chatId,id] of Object.entries(saved?.workspaces??{}))if(typeof id==='string')this.selected.set(chatId,id);
        for(const chatId of saved?.guide?.seen??[])if(typeof chatId==='string')this.guideSeen.add(chatId);
    }
    snapshotPreferences(){return {mobile:{...this.options.surfaceState?.load?.()?.mobile,workspaces:Object.fromEntries(this.selected),guide:{seen:[...this.guideSeen].slice(-512)}}};}
    markPersisted(snapshot){const seen=snapshot?.mobile?.guide?.seen;if(!Array.isArray(seen))return;for(const id of seen)if(typeof id==='string')this.guideSeen.add(id);const persisted=new Set(seen);for(const id of this.guides)if(!persisted.has(id))this.guides.delete(id);}
    dispose(){this.views.clear();this.tokens.clear();this.reads.clear();this.inputs.clear();this.lived.clear();this.unsubscribe?.();this.unsubscribe=undefined;for(const stamp of this.lived.values())stamp.closed=true;this.syncing.clear();this.guides.clear();}
    get map(){return this.options.sessionMap;}
    isRunning(chatId){return this.bridge.refuseWhileWorking(chatId);}
    isLive(id){return this.options.agentStore.get(id)?.status==='running';}
    async notify(chatId,text){if(text)await this.transport.sendText(chatId,text);}
    token(chatId,meta={}) {
        const value=`m${Math.random().toString(36).slice(2)}${Date.now()}`; this.tokens.set(value,{chatId,meta});
        while(this.tokens.size>512) this.tokens.delete(this.tokens.keys().next().value); return value;
    }
    scope(action) {
        const t=this.tokens.get(action.value?.token); return t?.chatId===String(action.chatId)&&t?.messageId===String(action.messageId) ? { ...t.meta, target:action.messageId } : undefined;
    }
    /** Retire only an actually clicked guide token; a rejected callback must not suppress the guide. */
    async markGuideUsed(chatId){
        const id=String(chatId);this.guides.delete(id);if(this.guideSeen.has(id))return;this.guideSeen.add(id);
        try{await this.bridge.persistSurfaceState();}catch(error){this.guideSeen.delete(id);this.guides.add(id);throw error;}
    }
    /** Optional, one-time shortcut after a new native result; failures never affect the submitted turn. */
    async offerGuide(chatId){
        const id=String(chatId),state=this.options.surfaceState;if(this.guides.has(id)||this.guideSeen.has(id))return;
        const saved=state?.load?.();if(!saved?.mobile?.workspaces&&!saved?.mobile?.guide?.seen)return;
        this.guides.add(id);
        try{ if(await this.guide(id)){await this.bridge.persistSurfaceState();} }
        catch(error){this.guides.delete(id);this.logger.warn(`mobile guide: ${String(error)}`);throw error;}
    }
    async guide(chatId){
        const view=mobileCard(t('mobile.action.sessionHome'),'blue',[{tag:'markdown',content:t('mobile.guide.intro')},{tag:'action',actions:[mobileButton(t('mobile.action.workspaces'),'workspace-browser',{},'primary'),mobileButton(t('mobile.action.sessions'),'session-browser'),mobileButton(t('mobile.action.history'),'history-latest')]},{tag:'action',actions:[mobileButton(t('mobile.action.new'),'mobile-new')]},{tag:'note',elements:[{tag:'plain_text',content:t('mobile.guide.note')}]}]);return this.put(chatId,undefined,view,{guide:true});
    }
    async put(chatId,messageId,card,meta={}) {
        if(this.disposed)return;
        if(messageId&&!meta.live&&!meta.finished)this.stopWatching(chatId,messageId);
        if(meta.guide)for(const a of card.elements.flatMap(e=>e.actions??[]))a.value={...a.value,guide:true};
        const key=String(chatId), originalId=messageId, prior=this.views.get(messageId);
        const old=[...this.tokens].filter(([,v])=>v.messageId===String(originalId??'')&&v.chatId===key);const token=this.token(key,meta);
        const stamped={...card,elements:card.elements.map(e=>e.tag==='action' ? {...e,actions:e.actions.map(a=>a.value?.kind ? {...a,value:{...a.value,token}} : a)}:e)};
        if(prior) { if(this.views.get(messageId)!==prior) return; for(const[id] of old) this.tokens.delete(id); await this.transport.updateCard(messageId,stamped); }
        else { const reply=await this.transport.sendCard(chatId,stamped); messageId=reply?.messageId; if(!messageId) return; for(const[id] of old)this.tokens.delete(id); }
        this.views.delete(messageId); this.views.set(messageId,{chat:key,meta}); this.tokens.set(token,{chatId:key,messageId:String(originalId ?? messageId),meta});
        while(this.views.size>256)this.views.delete(this.views.keys().next().value); return messageId;
    }
    async message(message) {
        if(!this.bridge.dedup.claim(message.messageId)) return;
        try{
            if(!await this.bridge.shouldRespond(message)) return;
            this.bridge.touchChatState(message.chatId); this.bridge.configureReplyTarget(message);
            const chatId=message.chatId, raw=String(message.text??'').trim(), pending=this.inputs.get(String(chatId));
            if(pending && !raw.startsWith('/')) { this.inputs.delete(String(chatId)); await this.replyText(pending,raw); }
            else {
                if(this.options.agentStore.get(String(this.map.get(message.chatId))))return;// Only suppress unsolicited welcome/commands; a pending input must be consumed even while an agent exists.
                const m=raw.replace(/^\/+/,'').match(/^(history|历史|sessions|会话|workspaces|工作区)(?:\s+(.*))?$/i); if(!m) return;
                const arg=(m[2]??'').trim();
                if(/workspace|工作区/.test(m[1])) { if(!arg)await this.home(chatId); else if(arg.startsWith('/')||arg.startsWith('~'))await this.switchExact(chatId,arg); else await this.workspaces(chatId,0,arg); }
                else if(arg)await this.historySelect(chatId,arg); else if(/session|会话/.test(m[1]))await this.sessions(chatId); else await this.historySelect(chatId,'');
            }
            this.bridge.dedup.commit(message.messageId);
        }catch(e){this.bridge.dedup.release(message.messageId);throw e;}
    }
    async replyText(pending,text) {
        const chatId=pending.chatId; if(!text)return this.notify(chatId,t('mobile.input.invalid'));
        if(pending.kind==='workspace-search')return this.workspaces(chatId,0,text);
        if(pending.kind==='session-search')return this.sessions(chatId,'all',text);
        if(pending.kind==='history-search')return this.historySelect(chatId,text);
        if(pending.kind==='workspace-add')return this.addWorkspace(chatId,text);
        if(pending.kind==='workspace-rename') {
            const ws=this.options.getWorkspaceRegistry?.()?.get?.(pending.id); if(!ws)return this.notify(chatId,t('panel.action.workspaceUnknown'));
            if(text.length>100)return this.notify(chatId,t('mobile.workspace.nameInvalid'));
            try{await ws.setTitle(text);}catch(e){return this.notify(chatId,t('panel.action.workspaceRenameFailed',{message:String(e)}));}
            return this.workspaceDetail(chatId,ws.id);
        }
    }
    async ask(action,meta,kind,prompt) {
        this.inputs.set(String(action.chatId),{kind,chatId:action.chatId,...(meta.id?{id:meta.id}:{})});
        return this.put(action.chatId,action.messageId,mobileCard(t('mobile.action.enterText'),'blue',[{tag:'markdown',content:prompt},{tag:'action',actions:[mobileButton(t('mobile.input.cancel'),'mobile-input-cancel')]}]),meta);
    }
    async selectOption(action) {
        const opt=typeof action.option==='string'?action.option:action.value?.option??action.value?.selectedOption; return typeof opt==='string'?opt:undefined;
    }

    async canRead(chatId,row) {
        const visibility=this.options.sessionVisibility??'all';
        if(visibility==='all')return this.bridge.canAccessSession(chatId,row.sessionId);
        if(visibility==='chat')return this.map.sessionsFor(chatId).includes(row.sessionId);
        if(row.archived)return false;
        return this.canReadWorkspace(chatId,row.cwd);
    }
    async canReadWorkspace(chatId,path) {
        if(typeof path!=='string'||!path)return false;
        if(samePath(this.map.cwdFor(chatId),path))return true;
        const rows=await this.options.listSessions?.({scope:'workspace',cwd:path})??[];
        return rows.some(r=>r.sessionId&&r.cwd&&samePath(r.cwd,path)&&this.map.sessionsFor(chatId).includes(r.sessionId));
    }
    async rowFor(chatId,id) {
        if(typeof id!=='string'||!id)return undefined;
        let rows=await this.load(chatId,'all');
        if(!rows.some(row=>row.sessionId===id&&row.archived)&&!rows.some(row=>row.sessionId===id)){
            // Explicitly addressed history can include archived saved sessions when the configured visibility permits them. For workspace scope, keep the current workspace/bound-session restriction from canReadWorkspace.
            const rawArchived=await this.options.listSessions?.({scope:this.options.sessionVisibility??'all',archived:true})??[id];
            let archived=rawArchived.filter(r=>r.sessionId&&!r.live).map(r=>({...r,archived:true}));
            if((this.options.sessionVisibility??'all')==='workspace')archived=archived.filter(r=>samePath(r.cwd,this.map.cwdFor(chatId))&&this.map.sessionsFor(chatId).includes(r.sessionId));
            rows=[...rows,...archived.map(r=>({...r,archived:true}))];
        }
        for(const row of rows) if(row.sessionId===id&&await this.canRead(chatId,row))return row;
        return undefined;
    }
    async load(chatId,scope='all',query='',withTitles=false) {
        const visibility=this.options.sessionVisibility??'all';
        if(visibility==='chat'||scope==='chat') {
            const raw=await this.options.listSessions?.({scope:'all'})??await this.bridge.loadSessions(chatId,false,'all');
            const ids=new Set(this.map.sessionsFor(chatId));
            return (raw??[]).filter(r=>ids.has(r.sessionId)&&sessionMatchesQuery(r,query)).map(r=>({...r,current:this.map.get(chatId)===r.sessionId}));
        }
        // The session picker is metadata-only so opening the history picker/workspace
        // stays cheap. The session-management buttons MUST show the user-facing display
        // name, so that one view opts into the full (cached/projection-first) title list.
        const list=withTitles?this.options.listSessions:(this.options.listSessionsForPicker??this.options.listSessions);
        if(list) return await this.bridge.loadSessions(chatId,false,visibility==='workspace'?'workspace':scope,query,list)??[];
        return await this.bridge.loadSessions(chatId,false,visibility==='workspace'?'workspace':scope,query)??[];
    }

    async allWorkspaces() {
        const out=new Map(),registry=this.options.getWorkspaceRegistry?.(),seen=new Set();
        for(const ws of registry?.list?.()??[]){const path=workspaceMainDirectory(registry,ws);if(typeof path!=='string')continue;const key=normalizePath(path);const row={id:ws.id??ws.workspaceId,path,name:plain(ws.title||basename(path),80),title:ws.title,workspace:ws};out.set(seen.has(key)?key+'\0'+String(row.id??out.size):key,row);seen.add(key);}
        const dirs=await listWorkspaceDirectories(this.options.repoRoots??[],{extraPaths:[...this.map.favoriteWorkspaces()??[],...this.map.recentWorkspaces(12)??[]]});
        for(const d of dirs)if(d.name!=='.dsh_feishu'&&!seen.has(normalizePath(d.path))){seen.add(normalizePath(d.path));out.set(normalizePath(d.path),{path:d.path,name:plain(d.name,80)});}
        return [...out.values()];
    }
    async wsFor(path,id) {
        const registry=this.options.getWorkspaceRegistry?.(); let ws=id?registry?.get?.(id):undefined;
        if(!ws&&path)ws=(await this.allWorkspaces()).find(w=>samePath(w.path,path))?.workspace;
        if(!ws)return undefined;
        const directory=workspaceMainDirectory(registry,ws);
        return directory!==undefined&&await workspaceDirectoryStatus(ws,directory)!=='missing-dir'&&(!path||samePath(path,directory))?ws:undefined;
    }
    async workspaces(chatId,page=0,query='') {
        let all; try{all=await this.allWorkspaces();}catch(e){this.logger.warn(`mobile workspaces ${String(e)}`);return this.notify(chatId,t('mobile.workspaces.registryUnavailable'));}
        const q=query.trim().toLocaleLowerCase(),shown=all.filter(w=>(w.name+' '+w.path).toLocaleLowerCase().includes(q));
        const p=sessionPage(shown,page,8),cwd=this.map.cwdFor(chatId),fav=this.map.favoriteWorkspaces()??[], favorites=Array.isArray(fav)?fav:[];
        const card=mobileCard(t('mobile.workspaces.title'),'blue',[{tag:'markdown',content:(cwd?`● ${cwd}`:t('mobile.workspaces.noCurrent'))+'\n'+t('mobile.workspaces.ask')},{tag:'action',actions:[mobileButton(t('sessions.list.find'),'workspace-search'),mobileButton(t('mobile.action.add'),'workspace-add'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]},{tag:'hr'}]);
        if(!shown.length)card.elements.push({tag:'markdown',content:t('mobile.workspaces.empty')});
        const pick=card.elements.flatMap(e=>e.actions??[]).find(a=>a.tag==='select_static');if(pick)pick.value={...pick.value,snapshot:{workspace:p.rows[0]?.path??''}};
        for(const w of p.rows) {
            card.elements.push({tag:'markdown',content:(samePath(w.path,cwd)?'● ':'')+(favorites.includes(w.path)?'★ ':'')+'**'+w.name+'** · `'+w.path+'`'},{tag:'action',actions:[
                mobileButton(t('mobile.workspace.open'),'workspace-enter',{workspace:w.path,id:w.id??''},'primary'), ...(w.id?[mobileButton(t('mobile.action.manage'),'m-workspace-edit',{snapshot:{id:w.id,path:w.path}})]:[]),
                mobileButton(favorites.includes(w.path)?t('mobile.workspace.unfavorite'):t('mobile.workspace.favorite'),'workspace-favorite-toggle',{snapshot:{path:w.path,id:w.id??''}}),
            ]});
        }
        if(p.total)card.elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.page',{current:p.page+1,total:p.count,count:p.total})}]});
        if(p.count>1)card.elements.push({tag:'action',actions:[...(p.page>0?[mobileButton(t('card.page.prev'),'workspace-page',{page:p.page-1})]:[]),...(p.page+1<p.count?[mobileButton(t('card.page.next'),'workspace-page',{page:p.page+1})]:[])]});
        return this.put(chatId,undefined,card,{query:q,page:p.page});
    }

    async workspace(chatId,path,id) {
        // Reading a workspace never needs a filesystem scan. Only switching checks whether the folder still exists.
        const registry=this.options.getWorkspaceRegistry?.();
        let ws=id?registry?.get?.(id):undefined;
        if(!ws&&path)ws=(await this.allWorkspaces().catch(()=>[])).find(w=>samePath(w.path,path))?.workspace;
        const directory=ws?workspaceMainDirectory(registry,ws):undefined;
        if(!ws||directory===undefined||(path&&!samePath(path,directory)))return this.notify(chatId,t('panel.action.workspaceUnknown'));
        const cwd=this.map.cwdFor(chatId),name=plain(ws.title||basename(directory)),rows=(await this.load(chatId,'all')).filter(r=>samePath(r.cwd,directory));
        const card=mobileCard(t('mobile.workspace.title',{name:name.slice(0,60)}),'blue',[{tag:'markdown',content:`**${name}** · ${directory}`},{tag:'action',actions:[...(!samePath(cwd,directory)?[mobileButton(t('mobile.action.useWorkspace'),'workspace-use',{},'primary')]:[]),mobileButton(t('mobile.action.manage'),'m-workspace-edit',{}),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]},{tag:'hr'},{tag:'markdown',content:t('mobile.workspace.sessions')}]);
        if(rows.length) {
            const options=rows.slice(0,50).map(r=>({text:{tag:'plain_text',content:plain((r.live?'▶ ':'')+(r.title?.trim()||r.sessionId),80)},value:r.sessionId}));
            card.elements.push({tag:'action',actions:[{tag:'select_static',placeholder:{tag:'plain_text',content:t('mobile.workspace.openSession')},options,value:{kind:'session-open'}}]});
            card.elements.push({tag:'action',actions:[{tag:'select_static',placeholder:{tag:'plain_text',content:t('mobile.workspace.switchSession')},options,value:{kind:'session-switch'}}]});
        }else card.elements.push({tag:'markdown',content:t('mobile.workspace.noSessions')});
        card.elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.workspace.viewOnlyNote')}]});
        return this.put(chatId,undefined,card,{id:ws.id??ws.workspaceId??'',path:directory});
    }
    async workspaceDetail(chatId,id) {
        const registry=this.options.getWorkspaceRegistry?.(),ws=registry?.get?.(id); if(!ws)return this.notify(chatId,t('panel.action.workspaceUnknown'));
        const [view]=await listRegisteredWorkspaces(registry,[ws]); const directory=view?.path??'';
        const card=buildWorkspaceDetailCard(view,this.map.cwdFor(chatId)); card.elements=card.elements.filter(e=>e.tag!=='action'||e.actions?.some(a=>a.value?.kind==='workspace-pick'));
        card.elements.unshift({tag:'action',actions:[mobileButton(t('mobile.action.viewSessions'),'workspace-enter',{workspace:directory},'primary'),mobileButton(t('mobile.action.renameWorkspace'),'workspace-rename',{}),mobileButton(t('card.workspace.remove'),'workspace-remove',{},'danger'),mobileButton(t('mobile.action.backWorkspaces'),'workspace-browser')]});
        return this.put(chatId,undefined,card,{manage:true,id:String(ws.id??id),path:directory});
    }
    async switchWorkspace(chatId,path,id) {
        if(this.isRunning(chatId))return this.notify(chatId,t('command.error.turnRunning'));
        const ws=await this.wsFor(path,id);if(!ws)return this.notify(chatId,t('panel.action.workspaceUnknown'));
        const directory=workspaceMainDirectory(this.options.getWorkspaceRegistry?.(),ws); if(directory===undefined)return this.notify(chatId,t('panel.action.workspaceUnknown'));
        const resolved=resolveDirectory(directory); if(!resolved.ok||!samePath(resolved.path,directory))return this.notify(chatId,resolved.error??t('panel.action.workspaceUnknown'));
        const prior = this.options.agentStore.get(this.map.get(chatId)); if(prior?.status === 'running') return this.notify(chatId,t('command.error.turnRunning'));
        // Persist the new working directory and fresh route in one mapping snapshot.
        await this.map.setCwd(chatId,resolved.path,{defer:true}); await this.map.remint(chatId);
        if(ws.id??ws.workspaceId)this.selected.set(String(chatId),String(ws.id??ws.workspaceId)); else this.selected.delete(String(chatId)); await this.saveSelected();
        this.bridge.resetChatState(chatId);return this.home(chatId,t('mobile.status.workspaceSwitched',{name:plain(ws.title||basename(directory),80),session:this.map.get(chatId)}));
    }
    async switchExact(chatId,path) {
        const ws=(await this.allWorkspaces()).find(w=>samePath(w.path,path)); return ws?this.switchWorkspace(chatId,ws.path,ws.id):this.notify(chatId,t('mobile.workspaces.registryUnavailable'));
    }
    async addWorkspace(chatId,text) {
        if(this.isRunning(chatId))return this.notify(chatId,t('command.error.turnRunning'));
        const registry=this.options.getWorkspaceRegistry?.(),resolved=resolveDirectory(text.trim());
        if(!registry?.create)return this.notify(chatId,t('panel.action.workspaceRegistryUnavailable')); if(!resolved.ok)return this.notify(chatId,resolved.error);
        try{let ws=await registry.resolveByPath?.(resolved.path); ws??=await registry.create(resolved.path); const directory=ws?workspaceMainDirectory(registry,ws):undefined; if(!ws?.id||directory===undefined)throw Error('created workspace unavailable');await this.switchWorkspace(chatId,directory,ws.id);}
        catch(e){this.logger.warn(`mobile workspace add ${String(e)}`);return this.notify(chatId,t('panel.action.workspaceAddFailed',{message:String(e)}));}
    }
    async saveSelected() {
        // State API is optional for embedded hosts; the in-memory selection still governs this run.
        if(!this.options.surfaceState)return; await this.bridge.persistSurfaceState();
    }


    async sessions(chatId,scope='all',query='',page=0) {
        const visibility=this.options.sessionVisibility??'all'; if(visibility==='chat')scope='chat'; else if(visibility==='workspace')scope='workspace';
        if(!['all','workspace','chat'].includes(scope))return this.notify(chatId,t('mobile.error.stale'));
        let rows=await this.load(chatId,scope,query,true);
        rows=rows.filter(r=>r.origin!=='subagent');
        const p=sessionPage(rows,page,8);
        const card=mobileCard(t('sessions.list.title'),'blue',[
            ...(query?[{tag:'markdown',content:t('mobile.sessions.query',{query})}]:[]),
            {tag:'action',actions:[mobileButton(t('sessions.list.find'),'session-search'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]},
            {tag:'action',actions:['all','workspace','chat'].filter(s=>visibility==='all'||s==='chat').map(s=>mobileButton((s===scope?'✓ ':'')+t('sessions.scope.'+s),'session-scope',{scope:s},s===scope?'primary':'default'))},{tag:'hr'}]);
        if(!p.total)card.elements.push({tag:'markdown',content:query?t('sessions.list.noMatch',{query}):t('sessions.list.empty')});
        for(const r of p.rows){
            const shown=(r.current?'✓ ':r.live?'▶ ':'')+((r.title??'').trim()||t('common.untitled'));
            card.elements.push({tag:'action',actions:[mobileButton(plain(shown,80),'session-switch',{snapshot:{id:r.sessionId}},r.current?'primary':'default')]});
        }
        if(p.total)card.elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.page',{current:p.page+1,total:p.count,count:p.total})}]});
        if(p.count>1)card.elements.push({tag:'action',actions:[...(p.page>0?[mobileButton(t('card.page.prev'),'session-page',{page:p.page-1})]:[]),...(p.page+1<p.count?[mobileButton(t('card.page.next'),'session-page',{page:p.page+1})]:[])]});
        return this.put(chatId,undefined,card,{scope,query,page:p.page});
    }
    async detail(chatId,id) {
        const row=await this.rowFor(chatId,id); if(!row)return this.notify(chatId,t('resume.error.sessionUnavailable'));
        let log;try{log=await this.options.readSession?.(id);}catch(e){this.logger.warn(`mobile detail ${String(e)}`);}
        const messages=log?.events?sessionHistoryMessages(log.events):[];
        const view=sessionDetailProjection({row,messages,readFailed:!log,archived:row.archived??false,live:this.isLive(id)});
        const card=buildSessionDetailCard(view,false,false);
        card.elements=card.elements.filter(e=>e.tag!=='action');
        card.elements.unshift({tag:'action',actions:[mobileButton(t('sessions.action.history'),'history-browse',{snapshot:{id,page:0}},'primary'),...(log&&!row.archived&&!row.live&&!this.isRunning(chatId)?[mobileButton(t('mobile.history.continue'),'history-continue',{snapshot:{id}})]:[])]},{tag:'action',actions:[mobileButton(t('mobile.action.sessions'),'session-browser'),mobileButton(t('mobile.action.workspaces'),'workspace-browser'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]});
        return this.put(chatId,undefined,card,{path:row.cwd??''});
    }


    async history(chatId,id,page=0,target) {
        const row=await this.rowFor(chatId,id); if(!row)return this.notify(chatId,t('resume.error.sessionUnavailable'));
        let log;try{log=await this.options.readSession?.(id);}catch(e){this.logger.warn(`mobile history ${String(e)}`);}
        let p;if(log?.events){const messages=sessionHistoryMessages(log.events);p=splitMessages(messages,Number(page),3);p.messages=p.messages.map(m=>({...m,text:historyViewSpan(m.text)}));}
        const card=buildMobileHistoryCard({sessionId:id,title:row.title??'',workspace:row.cwd,page:p,readFailed:!p,archived:row.archived??false,current:this.map.get(chatId)===id,running:this.isLive(id)});
        for (const e of card.elements) if(e.tag==='action') {
            for(const a of e.actions) if(a.value?.kind==='history-browse'&&a.value?.page!==undefined&&p) a.value={...a.value,sessionId:id,kind:'history-page',page:Number(a.value.page)};
            e.actions=e.actions.filter(a=>!['mobile-open','session-browser','history-continue'].includes(a.value?.kind));
        }
        card.elements=card.elements.filter(e=>e.tag!=='action'||e.actions.length>0);
        if(p && !samePath(row.cwd??'',this.map.cwdFor(chatId)) && !row.archived && !row.live && !this.isRunning(chatId)) card.elements.push({tag:'action',actions:[mobileButton(t('mobile.history.continue'),'history-continue',{snapshot:{id}})]});
        if(p) card.elements.push({tag:'action',actions:[mobileButton(t('mobile.history.backSessions'),'session-browser'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]});
        if(p && !p.total) card.elements.push({tag:'markdown',content:t('sessions.history.empty')});
        card.header.template=p?'blue':'orange';
        // The builder already supplies the retry button (history-browse). Add only
        // the safe return links here; a second retry duplicates the same action row.
        if(!p) card.elements.push({tag:'action',actions:[mobileButton(t('mobile.action.sessions'),'session-browser'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]});
        if(p) {
            card.elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.history.quiet')}]});
        }
        return this.put(chatId,target,card,{id,page:p?.page??0,path:row.cwd??'',...(!p?{retry:true}:{})});
    }
    async commandWorkspace(chatId,arg) { if(!arg) return this.workspaces(chatId,0,''); return arg.startsWith('/')||arg.startsWith('~') ? this.switchExact(chatId,arg) : this.workspaces(chatId,0,arg); }
    async historySelect(chatId,arg) {
        const rows=await this.load(chatId,'all'),q=arg.trim();
        if(q){const exact=await this.rowFor(chatId,q);if(exact)return this.history(chatId,exact.sessionId,0);const found=rows.filter(r=>sessionMatchesQuery(r,q));if(found.length)return this.history(chatId,found[0].sessionId,0);return this.sessions(chatId,'all',q);}
        if(rows.length){
            const card=mobileCard(t('mobile.history.title'),'blue',[{tag:'markdown',content:t('mobile.history.choose')+'\n'+t('mobile.history.quiet')},{tag:'action',actions:[{tag:'select_static',placeholder:{tag:'plain_text',content:t('mobile.history.title')},options:rows.slice(0,50).map(r=>({text:{tag:'plain_text',content:plain((r.live?'▶ ':'')+(r.title?.trim()||r.sessionId),80)},value:r.sessionId})),value:{kind:'history-pick'}}]},{tag:'action',actions:[mobileButton(t('mobile.action.history'),'history-search'),mobileButton(t('mobile.action.sessions'),'session-browser'),mobileButton(t('mobile.action.workspaces'),'workspace-browser'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]}]);
            return this.put(chatId,undefined,card,{});
        }
        return this.sessions(chatId);
    }
    async subscribe(chatId,id) {
        if(id===this.map.get(chatId))return this.home(chatId);
        if(this.isRunning(chatId))return this.notify(chatId,t('command.error.turnRunning'));
        const row=await this.rowFor(chatId,id);if(!row||row.archived||row.live)return this.notify(chatId,t('resume.error.sessionUnavailable'));
        const result=await this.bridge.resumeSession(chatId,row.sessionId,row.cwd??'');
        if(result?.kind!=='success')return this.notify(chatId,result?.text??t('panel.action.sessionUnavailable'));
        return this.home(chatId,result.text);
    }
    register() {
        const b=this.bridge,runtime=this,originalNow=b.constructor.prototype.handleCardActionNow,originalEnqueue=b.constructor.prototype.enqueueChat;
        b.handleCardActionNow=function(action){
            const kind=action?.value?.kind;
            // Reply-card navigation has no runtime token and stays with StreamingCardController,
            // which validates it against the turn record. Mobile cards are token-stamped by
            // runtime.put; the streaming controller has no record for them and would drop them.
            if(kind==='mobile-open'&&!action.value?.token)return originalNow.call(b,action);
            if(cardActionDeniedBy(action,b.options.allowedChats,b.options.allowedUsers,b.options.allowAll===true))return;
            if(!MOBILE_KINDS.has(kind))return originalNow.call(b,action);
            return runtime.action(action);
        };
        const originalDispose=b.dispose; b.dispose=async function(){runtime.dispose(); runtime.syncing.clear(); return originalDispose.call(b);};
        const enqueue=originalEnqueue.bind(b); b.handleMessage=(message)=>enqueue(message.chatId,()=>b.handleMessageNow(message));
        const emit = b.options.onSessionEvent;
        b.options.onSessionEvent=(listener)=>{
            const unwatch=emit((id,event)=>{ listener(id,event); if(['turn/start','tool/call','tool/result','assistant/message','turn/end','compaction/start','compaction/end'].includes(event.type))for(const [chatId,card] of this.lived)if(card.id===id && (event.type==='turn/end'||this.map.get(chatId)===id))this.publish(chatId,event.type==='turn/start'?200:event.type==='turn/end'?450:900); });
            this.unsubscribe=unwatch; return unwatch;
        };
    }
    stopWatching(chatId,messageId){const stamp=this.lived.get(String(chatId));if(messageId&&stamp?.messageId===messageId)stamp.closed=true;}
    async action(action) {
        const scoped=this.scope(action);if(!scoped)return this.notify(action.chatId,t('mobile.error.stale'));
        const snapshot=action.value?.snapshot;
        const meta=snapshot && typeof snapshot==='object' && !Array.isArray(snapshot) ? {...scoped,...snapshot} : scoped;
        if(meta.guide){
            try{await this.markGuideUsed(action.chatId);}catch(error){this.logger.warn(`mobile guide acknowledgment failed: ${String(error)}`);}
        }
        const c=action.chatId,kind=action.value.kind,page=Number(action.value.page??meta.page??0),id=meta.id??action.value.id,pick=await this.selectOption(action);
        try {
            switch(kind) {
                case 'mobile-open': return this.home(c);
                case 'workspace-browser': return this.workspaces(c,meta.page??0,meta.query??'');
                case 'workspace-search': return this.ask(action,meta,'workspace-search',t('mobile.workspaces.ask'));
                case 'workspace-add': return this.ask(action,meta,'workspace-add',t('mobile.input.workspacePath'));
                case 'workspace-page': return this.workspaces(c,page,meta.query??'');
                case 'workspace-enter': {
                    const raw=action.value.workspace??meta.workspace??meta.path; if(!raw)return this.workspaces(c,meta.page??0,meta.query??'');
                    const w=typeof raw==='string'&&raw.startsWith('{')?this.parse(raw):selectionWorkspace(action.option,raw);return this.workspace(c,w.path??raw,w.id??action.value.id??'');
                }
                case 'm-workspace-edit': return this.workspaceDetail(c,id);
                case 'workspace-use': return this.switchWorkspace(c,meta.path,id);
                case 'workspace-favorite-toggle': {
                    const ws=await this.wsFor(meta.path);if(!ws)return this.notify(c,t('panel.action.workspaceUnknown'));
                    const directory=workspaceMainDirectory(this.options.getWorkspaceRegistry?.(),ws);if(directory===undefined)return this.notify(c,t('panel.action.workspaceUnknown'));
                    const fav=await this.map.toggleFavoriteWorkspace(directory);await this.notify(c,t(fav?'command.info.workspaceFavorited':'command.info.workspaceUnfavorited',{path:directory})); return this.workspaces(c,meta.page??0,meta.query??'');
                }
                case 'workspace-rename': return this.ask(action,meta,'workspace-rename',t('mobile.input.workspaceName'));
                case 'workspace-remove': {
                    const ws=await this.wsFor(meta.path,id);if(!ws)return this.notify(c,t('panel.action.workspaceUnknown'));
                    const directory=workspaceMainDirectory(this.options.getWorkspaceRegistry?.(),ws);if(directory===undefined)return this.notify(c,t('panel.action.workspaceUnknown'));
                    return this.put(c,action.messageId,mobileCard(t('card.workspace.remove'),'orange',[{tag:'markdown',content:t('command.confirm.remove-workspace.message',{name:ws.title||basename(directory),path:directory})},{tag:'action',actions:[mobileButton(t('card.workspace.remove'),'workspace-remove-confirm',{},'danger'),mobileButton(t('mobile.input.cancel'),'m-workspace-edit')]}]),{...meta,confirmRemove:true});
                }
                case 'workspace-remove-confirm': {
                    if(!meta.confirmRemove)return this.notify(c,t('mobile.error.stale'));const registry=this.options.getWorkspaceRegistry?.(),ws=registry?.get?.(id);if(!ws)return this.notify(c,t('panel.action.workspaceUnknown'));
                    if(this.isRunning(c))return this.notify(c,t('command.error.turnRunning'));
                    const directory=workspaceMainDirectory(registry,ws);
                    const removed=await registry.delete(id);if(!removed)return this.notify(c,t('panel.action.workspaceUnknown'));
                    if(samePath(this.map.cwdFor(c),directory)){await this.map.clearCwd(c);this.selected.delete(String(c));await this.saveSelected();this.bridge.resetChatState(c);}
                    return this.notify(c,t('panel.action.workspaceRemoved',{name:ws.title||basename(directory)}));
                }
                case 'session-browser': return this.sessions(c);
                case 'session-scope': return this.sessions(c,meta.scope??'all');
                case 'session-search': return this.ask(action,meta,'session-search',t('mobile.sessions.ask'));
                case 'session-page': return this.sessions(c,meta.scope,meta.query??'',page);
                case 'session-open': return this.detail(c,pick??id);
                case 'session-history': case 'history-browse': case 'history-page': return this.history(c,id,page,meta.target);
                case 'history-latest': return this.history(c,await this.rowFor(c,this.map.get(c))?this.map.get(c):(await this.load(c)).find(r=>r.current||r.live)?.sessionId,0);
                case 'history-search': return this.ask(action,meta,'history-search',t('mobile.history.choose'));
                case 'history-pick': return pick?this.history(c,pick,0):this.notify(c,t('mobile.sessionRequired'));
                case 'history-retry': return meta.retry?this.history(c,id,page):this.notify(c,t('mobile.error.stale'));
                case 'session-switch': return this.subscribe(c,pick??id,meta.target);
                case 'history-continue': return this.subscribe(c,id,meta.target);
                case 'mobile-new': return this.newConversation(c);
                case 'mobile-input-cancel': {this.inputs.delete(String(c));return this.home(c);}
                case 'mobile-live': this.publish(c,0,true); return this.showLive(c);
                case 'mobile-live-progress': return meta.live ? this.showLive(c,meta.target,true) : this.notify(c,t('mobile.error.stale'));
                case 'mobile-live-stop': return this.stopTurn(c,id);
                default: return this.notify(c,t('mobile.error.navigation'));
            }
        }catch(e){
            this.logger.warn(`mobile action ${kind}: ${String(e)}`);const message=t('mobile.error.mutation');return this.notify(c,message);
        }
    }
    async home(chatId,status='') {
        const current=this.map.get(chatId),cwd=this.map.cwdFor(chatId),row=(await this.load(chatId,'chat')).find(r=>r.sessionId===current),live=this.isLive(current);
        const card=mobileCard(t('mobile.home.title'),live?'wathet':'blue',[]);
        const elements=[...(status?[{tag:'markdown',content:status}]:[]),{tag:'markdown',content:(live?'▶ '+t('mobile.status.running'):t('mobile.status.ready'))+' · '+(cwd?'`'+cwd+'`':t('mobile.home.noWorkspace'))+'\n'+(row?plain(row.title||current,100):t('mobile.home.sessionNote'))},{tag:'action',actions:[mobileButton(t('mobile.action.workspaces'),'workspace-browser',{},'primary'),mobileButton(t('mobile.action.sessions'),'session-browser'),mobileButton(t('mobile.action.history'),'history-latest')]},{tag:'action',actions:[...live?[mobileButton(t('mobile.live.title'),'mobile-live')]:[],mobileButton(t('mobile.action.new'),'mobile-new')]}];
        const workspaces=(await this.allWorkspaces().catch(()=>[])).slice(0,50);
        if(workspaces.length) elements.push({tag:'action',actions:[{tag:'select_static',placeholder:{tag:'plain_text',content:t('mobile.home.chooseWorkspace')},options:workspaces.map(w=>({text:{tag:'plain_text',content:plain((samePath(w.path,cwd)?'● ':'')+w.name,80)},value:JSON.stringify({path:w.path,id:w.id??''})})),value:{kind:'workspace-enter',snapshot:{workspace:workspaces[0].path}}}]});
        card.elements=elements;
        return this.put(chatId,undefined,card,{});
    }
    async newConversation(chatId) {
        if(this.isRunning(chatId))return this.notify(chatId,t('command.error.turnRunning'));
        if(!this.map.cwdFor(chatId))return this.workspaces(chatId);
        const prior=this.options.agentStore.get(this.map.get(chatId)); if(prior?.status==='running')return this.notify(chatId,t('command.error.turnRunning'));
        await this.map.remint(chatId,{defer:true});this.selected.delete(String(chatId));await this.saveSelected();this.bridge.resetChatState(chatId);
        return this.home(chatId,t('mobile.new.ready'));
    }
    async showLive(chatId,edit,immediate=false) {
        const id=this.map.get(chatId),agent=id?this.options.agentStore.get(id):undefined;if(!agent||agent.status!=='running')return this.notify(chatId,t('mobile.live.stopped'));
        // Retarget the existing progress card with a new closure before rendering.
        this.stopWatching(chatId,edit);
        const snap=this.bridge.streaming.state?.(chatId)??{rows:[],content:''},stamp=this.lived.get(chatId),since=stamp?.id===id?stamp.at:Date.now();this.lived.set(chatId,{id,at:since,chatId,messageId:edit??stamp?.messageId});
        const p=liveProgress({...snap,startedAt:since},Date.now());

        const liveText=snap.content?String(snap.content).slice(-1200):'';
        const content=[{tag:'markdown',content:`**${p.label}** · ${p.elapsed}`+(p.completed?` · ${t('mobile.live.completed',{count:p.completed})}`:'')}];
        if(liveText)content.push({tag:'markdown',content:t('mobile.live.transcript')+'\n\n'+liveText});
        const controls=[mobileButton(t('mobile.live.stop'),'mobile-live-stop',{},'danger'),mobileButton(t('mobile.live.refresh'),'mobile-live-progress')];
        controls.push(mobileButton(t('mobile.action.sessionHome'),'mobile-open'));
        content.push({tag:'action',actions:controls},{tag:'note',elements:[{tag:'plain_text',content:t('mobile.live.unfollow')}]});
        const view={config:{wide_screen_mode:true},header:{title:{tag:'plain_text',content:t('mobile.live.title')},template:'wathet'},elements:content};
        const target=edit??this.lived.get(chatId)?.messageId;
        const saved=await this.put(chatId,target,view,{id,live:true,page:edit?this.lived.get(chatId)?.page:undefined});
        if(saved)this.lived.set(chatId,{id,at:since,chatId,messageId:saved,page:target?(edit?this.lived.get(chatId)?.page??0:0):0});return saved;
    }
    async stopTurn(chatId,id) {
        if(this.isRunning(chatId))return this.notify(chatId,t('command.error.turnRunning'));
        const agent=id?this.options.agentStore.get(id):undefined;if(this.map.get(chatId)!==id||agent?.status!=='running')return this.notify(chatId,t('mobile.live.stopped'));
        try{await agent.cancel({kind:'user'},{keepInbox:true});this.bridge.schedulePanelRefresh(chatId);}catch(e){return this.notify(chatId,t('mobile.live.failed',{message:String(e)}));}
    }
    /** Native streaming stays authoritative; mobile patches only its own progress card. */
    publish(chatId,delay=0,immediate=false) {
        const prev=this.syncing.get(chatId)??Promise.resolve();
        const next=prev.catch(()=>{}).then(async()=>{
            if(delay>0&&!immediate)await new Promise(resolve=>{const timer=setTimeout(resolve,delay);timer.unref?.();});
            const stamp=this.lived.get(chatId),state=this.bridge.streaming.state?.(chatId);
            if(!stamp||stamp.closed||!state||this.map.get(chatId)!==stamp.id)return;
            const actual=this.options.agentStore.get(stamp.id); if(actual&&state.status==='working'&&actual.status!=='running')return;
            if(state.status==='working')return this.showLive(chatId,stamp.messageId);
            if(stamp.ended)return;stamp.ended=true;
            const tone=state.status==='done'?'green':state.status==='stopped'?'grey':'red';
            const finalCard=mobileCard(t('mobile.live.finished'),tone,[{tag:'markdown',content:state.content?String(state.content).slice(-1400):t('mobile.live.noText')},{tag:'action',actions:[mobileButton(t('mobile.action.history'),'history-latest'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]}]);
            await this.put(chatId,stamp.messageId,finalCard,{finished:true});
        });this.syncing.set(chatId,next);next.catch(error=>this.logger.warn(`mobile progress sync: ${String(error)}`));return next;
    }
}

function selectionWorkspace(option,known){if(typeof option!=='string')return {};if(!option.startsWith('{'))return {path:option};try{const p=JSON.parse(option);return typeof p.path==='string'?p:{path:known};}catch{return {path:known};}}
const historyViewSpan=(text,max=5800)=>{const input=stripAngleBrackets(String(text??''));if(input.length<=max)return input;const head=Math.floor(max*0.77);return input.slice(0,head)+'\n…\n'+input.slice(input.length-(max-head-1));};
const splitMessages=(messages,page,size)=>{const total=messages.length,count=Math.max(1,Math.ceil(total/size)),current=Math.min(Math.max(Number.isInteger(page)&&page>=0?page:0,0),count-1),end=total-current*size;return {total,page:current,pageCount:count,messages:messages.slice(Math.max(0,end-size),end)};};

