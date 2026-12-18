/** Atomic durable state for Feishu-only queues and delivery bookkeeping. */
import { readFileSync } from 'node:fs';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

export class SurfaceStateStore {
    file;
    logger;
    writable = true;
    persistenceTail = Promise.resolve();
    constructor(file, logger) {
        this.file = file;
        this.logger = logger;
    }
    load() {
        try {
            const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
            if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1)
                throw new Error('unsupported or malformed state document');
            return parsed;
        }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                return undefined;
            this.writable = false;
            this.logger?.error(`surface state load failed; preserving ${this.file} without overwriting it: ${String(error)}`);
            return undefined;
        }
    }
    /**
     * Queue one complete state snapshot for atomic replacement.
     * @returns a promise settled after the write or its logged failure.
     */
    persist(state) {
        if (!this.writable)
            return Promise.resolve();
        const content = JSON.stringify({ version: 1, ...state }, null, 2);
        const write = this.persistenceTail.then(() => writeFileAtomic(this.file, content, {
            mode: 0o600,
            dirMode: 0o700,
        }));
        const reported = write.catch((error) => {
            this.logger?.error(`surface state persist failed: ${String(error)}`);
        });
        this.persistenceTail = reported;
        return reported;
    }
}
