/**
 * Create one detached, immutable user message without importing a second
 * copy of the Host LLM runtime. The shape follows dsh-llm's public message
 * contract; the Session boundary remains the authority that admits it.
 */
import { randomUUID } from 'node:crypto';

function deepFreeze(value) {
    const pending = [value];
    const seen = new WeakSet();
    while (pending.length > 0) {
        const node = pending.pop();
        if (node === null || typeof node !== 'object' || seen.has(node))
            continue;
        seen.add(node);
        Object.freeze(node);
        pending.push(...Object.values(node));
    }
    return value;
}

/**
 * @param {{ content: readonly unknown[], source: Readonly<Record<string, unknown>> }} input
 * @returns {{ readonly id: string, readonly role: 'user', readonly content: readonly unknown[], readonly source: Readonly<Record<string, unknown>> }}
 */
export function createSurfaceUserMessage(input) {
    return deepFreeze(structuredClone({
        ...input,
        id: randomUUID(),
        role: 'user',
    }));
}
