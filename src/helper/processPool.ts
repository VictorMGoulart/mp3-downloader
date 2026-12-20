/**
 * Limite de processos do yt-dlp com duas filas:
 * - "download": baixa faixas (prioridade — é o que o usuário está esperando terminar);
 * - "metadata": listagem de playlist e buscas de metadados.
 *
 * Cada tipo tem seu próprio teto e há um teto global. Quando um processo termina, a vaga vai
 * primeiro para um download na fila; só depois para metadados. Assim uma playlist enorme
 * sendo enriquecida não atrasa downloads em andamento, e vice-versa os downloads não podem
 * ocupar as vagas reservadas aos metadados além do próprio teto.
 */
export type ProcessKind = "download" | "metadata";

export type PoolLimits = { global: number; download: number; metadata: number };

export class ProcessPool {
    private readonly active: Record<ProcessKind, number> = { download: 0, metadata: 0 };
    private readonly waiting: Record<ProcessKind, (() => void)[]> = { download: [], metadata: [] };

    constructor(private readonly limits: PoolLimits) {}

    private canStart(kind: ProcessKind): boolean {
        const total = this.active.download + this.active.metadata;
        return total < this.limits.global && this.active[kind] < this.limits[kind];
    }

    /** Libera quem estiver esperando, downloads primeiro. */
    private drain() {
        for (const kind of ["download", "metadata"] as const) {
            while (this.waiting[kind].length && this.canStart(kind)) {
                this.active[kind]++;
                this.waiting[kind].shift()!();
            }
        }
    }

    /** Espera uma vaga e devolve a função que a libera (idempotente). */
    async acquire(kind: ProcessKind): Promise<() => void> {
        // Respeita a ordem: se já há alguém do mesmo tipo esperando, entra no fim da fila.
        if (this.waiting[kind].length === 0 && this.canStart(kind)) this.active[kind]++;
        else await new Promise<void>((r) => this.waiting[kind].push(r));

        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.active[kind]--;
            this.drain();
        };
    }

    stats() {
        return {
            active: { ...this.active },
            waiting: { download: this.waiting.download.length, metadata: this.waiting.metadata.length },
        };
    }
}

/**
 * Tetos padrão:
 * - downloads: jobs simultâneos × faixas em paralelo por job;
 * - metadados: buscas em paralelo + 1 listagem de playlist;
 * - global: `YTDLP_MAX_PROCESSES` ou a fórmula antiga (maior dos dois + 1).
 */
export function poolLimits(opts: {
    maxConcurrentJobs: number;
    downloadConcurrency: number;
    topicLookupConcurrency: number;
    maxProcesses?: number;
}): PoolLimits {
    const download = opts.maxConcurrentJobs * opts.downloadConcurrency;
    const metadata = opts.topicLookupConcurrency + 1;
    const global = opts.maxProcesses && opts.maxProcesses > 0 ? opts.maxProcesses : Math.max(download, opts.topicLookupConcurrency) + 1;
    // Downloads nunca ocupam todas as vagas: a listagem de uma playlist sempre consegue rodar.
    return { global, download: Math.min(download, Math.max(1, global - 1)), metadata: Math.min(metadata, global) };
}
