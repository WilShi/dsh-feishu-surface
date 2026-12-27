import { basename } from "node:path";
import { t } from "../i18n/index.js";
import { actionValue, stripAngleBrackets, truncateHead } from "../cards/render.js";
import { MOBILE_OPTION_LIMIT, normalizePath, sessionPage } from "../mobile-navigation.js";
export function mobileCard(title,template,elements){return {config:{wide_screen_mode:true},header:{title:{tag:"plain_text",content:truncateHead(title,80)},template},elements};}
export function mobileButton(label,kind,extra={},type="default"){
    const {snapshot,...rest}=extra;
    const value=actionValue({kind,...rest});
    // Button snapshot metadata must survive as structured data: actionValue
    // only stringifies flat fields, so String(snapshot) would erase its ids.
    if(snapshot && typeof snapshot==='object' && !Array.isArray(snapshot))value.snapshot=snapshot;
    return {tag:"button",text:{tag:"plain_text",content:truncateHead(label,80)},type,value};
}
export function mobileSelect(placeholder,kind,options){return {tag:"select_static",placeholder:{tag:"plain_text",content:placeholder},options,value:actionValue({kind})};}
function sessionSelectOptions(rows){return rows.map(row=>({text:{tag:"plain_text",content:truncateHead(((row.current?"● ":"")+(row.title??row.sessionId)).replace(/[*_~]/g,""),80)},value:row.sessionId}));}
export function buildMobileHomeCard({current,running,workspace,statusLine,sessions=[],workspaces=[]}){const title=current?.title??current?.sessionId??t("mobile.status.fresh"); const state=running?t("mobile.status.running"):current?t("mobile.status.ready"):t("mobile.status.fresh");const els=[{tag:"markdown",content:"**"+state+"** · "+(workspace?basename(workspace.path):t("mobile.home.noWorkspace"))+"\n"+title},...(statusLine?[{tag:"markdown",content:statusLine}]:[]),{tag:"action",actions:[mobileButton(t("mobile.action.workspaces"),"workspace-browser",{},"primary"),mobileButton(t("mobile.action.sessions"),"session-browser"),mobileButton(t("mobile.action.history"),"history-browse",{sessionId:current?.sessionId??"",page:0})]},{tag:"hr"}]; if(workspaces.length){els.push({tag:"markdown",content:"**"+t("mobile.home.workspaces")+"**"},{tag:"action",actions:[mobileSelect(t("mobile.home.chooseWorkspace"),"workspace-enter",workspaces.slice(0,MOBILE_OPTION_LIMIT).map(w=>({text:{tag:"plain_text",content:truncateHead(w.name,80)},value:w.path})))]});}else els.push({tag:"markdown",content:t("mobile.home.noRegistry")});if(sessions.length)els.push({tag:"markdown",content:"**"+t("panel.dashboard.recent")+"**"},{tag:"action",actions:[mobileSelect(t("mobile.action.sessions"),"session-switch",sessionSelectOptions(sessions.slice(0,MOBILE_OPTION_LIMIT)))]}); return mobileCard(t("mobile.home.title"),running?"wathet":"blue",els);}
export function buildMobileWorkspaceCard({ workspace, sessions = [], currentCwd }) {
  const name = workspace?.name ?? ''; const isCurrent = normalizePath(workspace?.path) === normalizePath(currentCwd);
  const path = '`' + workspace?.path + '`'; const heading = '**' + stripAngleBrackets(name) + '**'; const elements = [
    { tag:'markdown', content: workspace?.path ? heading + '\n' + stripAngleBrackets(path) : heading },
    { tag:'action', actions:[...(!isCurrent ? [mobileButton(t('mobile.action.useWorkspace'),'workspace-use',{workspaceId:workspace.workspaceId ?? '',path:workspace.path},'primary')]:[]),mobileButton(t('mobile.action.sessionHome'),'mobile-open')] },
    ...(workspace?.workspaceId ? [{ tag:'action', actions:[mobileButton(t('mobile.action.manage'),'workspace-inspect',{workspaceId:workspace.workspaceId})] }] : []),
    { tag:'hr' }, { tag:'markdown', content:t('mobile.workspace.sessions') },
  ];
  if (sessions.length === 0) elements.push({ tag:'markdown', content:t('mobile.workspace.noSessions') });
  else elements.push({ tag:'action',actions:[mobileSelect(t('mobile.workspace.openSession'),'workspace-session-open',sessionSelectOptions(sessions.slice(0,MOBILE_OPTION_LIMIT))),mobileSelect(t('mobile.workspace.switchSession'),'session-switch',sessionSelectOptions(sessions.slice(0,MOBILE_OPTION_LIMIT)))] });
  elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.workspace.viewOnlyNote')}]});
  return mobileCard(t('mobile.workspace.title',{name:truncateHead(name,64)}),'blue',elements);
}
export function buildMobileSessionDirectoryCard({ title, rows, query, digest = '', archived = new Set(), scope = 'all' }) {
  const page = sessionPage(rows, 0); const elements = [{ tag:'markdown',content:title },{ tag:'action',actions:[mobileButton(t('sessions.list.find'),'session-search'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')] }];
  if (query) elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.sessions.query',{query})}]});
  elements.push({tag:'hr'});
  if (rows.length===0) return mobileCard(t('sessions.list.title'),'blue',[...elements,{tag:'markdown',content:query?t('sessions.list.noMatch',{query}):t('sessions.list.empty')}]);
  for (const r of page.rows) {
    elements.push({tag:'action',actions:[mobileButton(t('mobile.sessions.viewNamed',{title:truncateHead((r.title??'').trim()||r.sessionId,82)}),'session-open',{sessionId:r.sessionId,cwd:r.cwd??'',digest}),mobileButton(t('mobile.workspace.openHistory'),'history-browse',{sessionId:r.sessionId,page:0,digest})]});
    elements.push({tag:'note',elements:[{tag:'plain_text',content:[r.sessionId,r.current?'●':r.live?t('mobile.sessions.live'):'',archived.has(r.sessionId)?t('mobile.sessions.archived'):'',scope==='all'?r.cwd??'':''].filter(Boolean).join(' · ')}]});
  }
  elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.page',{current:page.page+1,total:page.count,count:page.total})}]});
  if(page.count>1) elements.push({tag:'action',actions:[...(page.page>0?[mobileButton(t('card.page.prev'),'session-directory-page',{page:page.page-1,digest})]:[]),...(page.page+1<page.count?[mobileButton(t('card.page.next'),'session-directory-page',{page:page.page+1,digest})]:[])]});
  return mobileCard(t('sessions.list.title'),'blue',elements);
}
export function buildMobileHistoryCard({sessionId,title='',page,readFailed=false,workspace,running=false,current=false,archived=false}) {
  const elements=[];
  if(title) elements.push({tag:'markdown',content:'**'+stripAngleBrackets(truncateHead(title.replace(/[*_`~]/g,''),100))+'** · '+sessionId});
  else elements.push({tag:'markdown',content:sessionId});
  if(workspace) elements.push({tag:'note',elements:[{tag:'plain_text',content:[workspace,running?t('mobile.sessions.live'):'',current?t('mobile.sessions.current'):'',archived?t('mobile.sessions.archived'):''].filter(Boolean).join(' · ')}]});
  if(readFailed||!page) return mobileCard(t('sessions.history.title'),'orange',[...elements,{tag:'hr'},{tag:'markdown',content:t('mobile.history.unavailable')},{tag:'action',actions:[mobileButton(t('card.panel.refresh'),'history-browse',{sessionId,page:0}),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]}]);
  const latest=page.page===0; const size=3; const from=latest?Math.max(1,page.total-2):(page.pageCount-page.page-1)*size+1; const to=page.pageCount-page.page===1?page.total:(page.pageCount-page.page)*size;
  elements.push({tag:'note',elements:[{tag:'plain_text',content:t('sessions.history.page',{current:page.page+1,total:page.pageCount,count:page.total})+' · '+from+'–'+to}]},{tag:'hr'});
  if(page.total===0) elements.push({tag:'markdown',content:t('sessions.history.empty')});
  for(const [i,m] of page.messages.entries()) {
    for(const text of m.text.match(/[\s\S]{1,1350}/g)??[]) elements.push({tag:'markdown',content:'**'+(m.role==='user'?t('sessions.history.user'):t('sessions.history.assistant'))+'**\n\n'+stripAngleBrackets(text)});
    if(i<page.messages.length-1) elements.push({tag:'hr'});
  }
  elements.push({tag:'action',actions:[...(latest&&!current&&!archived&&!running?[mobileButton(t('mobile.history.continue'),'history-continue',{sessionId,cwd:workspace??''},'primary')]:[]),mobileButton(t('mobile.action.sessions'),'session-browser'),mobileButton(t('mobile.action.sessionHome'),'mobile-open')]});
  if(page.pageCount>1) elements.push({tag:'action',actions:[...(page.page+1<page.pageCount?[mobileButton(t('sessions.history.older'),'history-browse',{sessionId,page:page.page+1},'primary')]:[]),...(page.page>0?[mobileButton(t('sessions.history.newer'),'history-browse',{sessionId,page:page.page-1})]:[])]});
  elements.push({tag:'note',elements:[{tag:'plain_text',content:t('mobile.history.note')}]});
  return mobileCard(t('sessions.history.title'),'blue',elements);
}
