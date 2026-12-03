type Job = () => Promise<void>;

interface Waiting {
    job: Job;
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason: unknown) => void;
}

interface KeyState {
    running: boolean;
    waiting?: Waiting;
}

function createWaiting(job: Job): Waiting {
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    return { job, promise, resolve, reject };
}

/**
 * Runs jobs side by side, but never two for the same key (a file) and never more than maxParallel in total.
 *
 * Requests are coalesced: while a job for a key is running, or is waiting for a free slot, only the newest request
 * for that key is kept. Everyone who asked for it gets the same promise. Jobs are expected to look at the current
 * state of the world when they start, so the newest request is all that matters.
 */
export class AnalysisScheduler {
    private active = 0;
    private readonly states = new Map<string, KeyState>();
    // Keys that have a waiting job, the one requested last at the end
    private readonly waitingKeys: string[] = [];

    constructor(private readonly maxParallel: number) {}

    run(key: string, job: Job): Promise<void> {
        let state = this.states.get(key);
        if (!state) {
            state = { running: false };
            this.states.set(key, state);
        }
        if (state.waiting) {
            // The newest job replaces the one that is waiting, and the file moves to the front of the line
            state.waiting.job = job;
            this.waitingKeys.splice(this.waitingKeys.indexOf(key), 1);
            this.waitingKeys.push(key);
            return state.waiting.promise;
        }
        state.waiting = createWaiting(job);
        const promise = state.waiting.promise;
        this.waitingKeys.push(key);
        this.startWaiting();
        return promise;
    }

    private startWaiting() {
        while (this.active < this.maxParallel) {
            // The file requested last goes first, it is the one the user is most likely looking at
            let index = this.waitingKeys.length - 1;
            while (index >= 0 && this.states.get(this.waitingKeys[index])!.running) {
                index--;
            }
            if (index < 0) {
                return;
            }
            const [key] = this.waitingKeys.splice(index, 1);
            const state = this.states.get(key)!;
            const waiting = state.waiting!;
            state.waiting = undefined;
            state.running = true;
            this.active++;
            // Starting in a microtask means that a job that throws synchronously is handled like any other failure
            Promise.resolve()
                .then(waiting.job)
                .then(waiting.resolve, waiting.reject)
                .finally(() => {
                    state.running = false;
                    this.active--;
                    if (!state.waiting) {
                        this.states.delete(key);
                    }
                    this.startWaiting();
                });
        }
    }
}