export class BuildDirLocks {
    private readonly tails = new Map<string, Promise<void>>();

    // Resolves, with a function that releases the lock, once nobody else holds the lock for the key.
    // Holders are served in the order they asked. Without a key (no build directory is used) nothing is shared,
    // so nothing is waited for.
    async acquire(key: string | undefined): Promise<() => void> {
        if (key === undefined) {
            return () => {};
        }
        const previous = this.tails.get(key) ?? Promise.resolve();
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const tail = previous.then(() => held);
        this.tails.set(key, tail);
        await previous;

        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            release();
            if (this.tails.get(key) === tail) {
                this.tails.delete(key);
            }
        };
    }
}