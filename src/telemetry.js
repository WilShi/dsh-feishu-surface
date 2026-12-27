/** In-memory progress signals over live session events, without altering existing streaming cards. */
import { t } from './i18n/index.js';

const elapsed = (ms) => ms < 2000 ? '' : ms < 60000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;

export class MobileProgress {
    constructor({ now = Date.now, visible = () => true, render = () => {}, beat = 30000 } = {}) {
        this.now = now; this.visible = visible; this.render = render; this.beat = beat; this.runs = new Map(); this.timer = undefined;
    }
    event(chatId, event) {
        if (event.type === 'turn/start') {
            this.runs.set(chatId, { since: this.now(), activeTool: undefined, current: t('telemetry.understanding'), done: 0 });
        }
        const run = this.runs.get(chatId); if (!run) return;
        if (event.type === 'tool/call') {
            run.activeTool = event.data?.callId; run.current = t('telemetry.tool', { name: event.data?.name ?? t('telemetry.kind.tool') }); run.lastTitle = run.current;
        } else if (event.type === 'tool/result') {
            if (run.activeTool !== event.data?.callId) return;
            run.activeTool = undefined; run.done += 1;
        } else if (event.type === 'assistant/message') {
            run.activeTool = undefined; run.current = t('telemetry.responding'); run.lastTitle = run.current;
        } else if (event.type === 'turn/end') { this.runs.delete(chatId); }
        if (event.type !== 'turn/end' && this.visible(chatId)) this.render(chatId);
    }
    state(chatId) {
        const run = this.runs.get(chatId); if (!run) return undefined;
        return { current: run.current, steps: run.done, elapsed: elapsed(this.now() - run.since) };
    }
    start() {
        if (this.timer !== undefined) return;
        this.timer = setInterval(() => {
            for (const chatId of this.runs.keys()) if (this.visible(chatId)) this.render(chatId);
        }, Math.max(1000, this.beat)); this.timer.unref?.();
    }
    dispose() { if (this.timer !== undefined) clearInterval(this.timer); this.timer = undefined; this.runs.clear(); }
}
