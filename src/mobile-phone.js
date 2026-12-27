/** Text follow-up initiated by a button, without mutating pending task input. */
export class MobilePrompt {
    constructor() { this.waiting = new Map(); }
    ask(chatId, kind, meta = {}) {
        this.waiting.set(String(chatId), { chatId: String(chatId), kind, meta });
    }
    cancel(chatId) { this.waiting.delete(String(chatId)); }
    pending(chatId) { return this.waiting.get(String(chatId)); }
    take(chatId, text) {
        const pending = this.waiting.get(String(chatId));
        const trimmed = String(text ?? '').trim();
        if (!pending || trimmed.startsWith('/')) return undefined;
        this.waiting.delete(String(chatId)); return { ...pending, value: trimmed };
    }
    dispose() { this.waiting.clear(); }
}
