/**
 * Fila FIFO de jobs em memória.
 * Até `maxRunning` rodam ao mesmo tempo; os próximos esperam (até `maxQueued`); além disso, recusa.
 * Quando um job termina (a promise de `start` resolve ou rejeita), o primeiro da fila começa.
 */
export type SubmitResult = "started" | "queued" | "full";

export class JobQueue<T> {
    private readonly running = new Set<T>();
    private readonly waiting: T[] = [];

    constructor(
        private readonly maxRunning: number,
        private readonly maxQueued: number,
        private readonly start: (job: T) => Promise<void>,
        /** Chamado quando a fila anda (para avisar as novas posições). */
        private readonly onQueueChange: () => void = () => {}
    ) {}

    submit(job: T): SubmitResult {
        if (this.running.size < this.maxRunning && this.waiting.length === 0) {
            this.run(job);
            return "started";
        }
        if (this.waiting.length >= this.maxQueued) return "full";
        this.waiting.push(job);
        return "queued";
    }

    /** Não cabe mais nenhum job (todos os slots ocupados e a fila cheia)? */
    get full(): boolean {
        return this.running.size >= this.maxRunning && this.waiting.length >= this.maxQueued;
    }

    /** Posição na fila (1 = o próximo a começar); 0 se não estiver na fila. */
    position(job: T): number {
        return this.waiting.indexOf(job) + 1;
    }

    /** Tira um job da fila (descartado antes de começar). Retorna false se ele não estava na fila. */
    remove(job: T): boolean {
        const i = this.waiting.indexOf(job);
        if (i < 0) return false;
        this.waiting.splice(i, 1);
        this.onQueueChange();
        return true;
    }

    get runningJobs(): T[] {
        return [...this.running];
    }

    get queuedJobs(): T[] {
        return [...this.waiting];
    }

    private run(job: T) {
        this.running.add(job);
        const done = () => {
            this.running.delete(job);
            this.next();
        };
        let started: Promise<void>;
        try {
            started = this.start(job);
        } catch {
            started = Promise.resolve();
        }
        started.then(done, done);
    }

    private next() {
        let moved = false;
        while (this.running.size < this.maxRunning && this.waiting.length) {
            this.run(this.waiting.shift()!);
            moved = true;
        }
        if (moved) this.onQueueChange();
    }
}

/**
 * Estimativa (segundos) para o Retry-After quando a fila está cheia: quanto falta para o job em
 * andamento mais adiantado terminar e abrir uma vaga. Limitada entre 30 s e 1 h.
 */
export function estimateRetryAfter(remainingTracksPerRunningJob: number[], secondsPerTrack: number): number {
    const remaining = remainingTracksPerRunningJob.length ? Math.min(...remainingTracksPerRunningJob) : 0;
    return Math.min(3600, Math.max(30, Math.ceil(remaining * secondsPerTrack)));
}

/** Média móvel do tempo por faixa (base das estimativas). */
export class TrackTimeEstimator {
    constructor(
        private seconds = 15,
        private readonly weight = 0.3
    ) {}

    record(durationMs: number, tracks: number) {
        if (tracks <= 0 || durationMs <= 0) return;
        const sample = durationMs / 1000 / tracks;
        this.seconds = this.seconds * (1 - this.weight) + sample * this.weight;
    }

    get secondsPerTrack(): number {
        return this.seconds;
    }
}
