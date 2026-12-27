/** A read-only, live viewport for a running chat. The authoritative chat->session binding is rechecked on each render. */
import { mobileButton, mobileCard } from './cards/mobile.js';
import { t } from './i18n/index.js';

export function formatLifespan(ms) {
    if (!Number.isFinite(ms) || ms < 2000) return '0s';
    if (ms < 60000) return `${Math.floor(ms / 1000)}s`;
    return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
}

/** Conservative labels; unknown activities remain visibly in progress without inventing a count. */
export function liveProgress(snapshot, now) {
    const rows = snapshot?.rows ?? [];
    const active = rows.findLast?.((row) => row.kind === 'tool' && row.status === 'running');
    const completed = rows.filter((row) => (row.kind === 'tool' && row.status !== 'running') || (row.kind === 'tool' && row.status === 'done')).length;
    const label = active ? t('mobile.live.tool', { name: active.name }) : snapshot?.content ? t('mobile.live.draft') : t('mobile.live.working');
    const elapsed = formatLifespan(now - (snapshot.startedAt ?? now));
    return { label, completed, elapsed };
}

export function buildLiveProgressCard(snapshot, binding, now) {
    const progress = liveProgress(snapshot, now);
    const text = snapshot?.content ? String(snapshot.content).slice(-600) : '';
    const card = mobileCard(t('mobile.live.title'), 'wathet', [
        { tag: 'markdown', content: `**${progress.label}** · ${progress.elapsed}${progress.completed ? ' · ' + progress.completed : ''}` },
        ...(text ? [{ tag: 'markdown', content: t('mobile.live.transcript') + '\n\n' + text }] : []),
        { tag: 'note', elements: [{ tag: 'plain_text', content: t('mobile.live.waiting') }] },
        { tag: 'action', actions: [mobileButton(t('mobile.live.stop'), 'mobile-live-stop', {}, 'danger'), mobileButton(t('mobile.live.more'), 'history-browse', { snapshot: { id: binding.sessionId } })] },
    ]);
    // Same binding as this control card, never a global session switch. Every
    // control is stamped again by the owning runtime.
    return { card, progress, sessionId: binding.sessionId, chatId: binding.chatId };
}
