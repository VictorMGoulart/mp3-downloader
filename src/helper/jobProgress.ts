/**
 * Progresso (0–100) de cada faixa com a soma mantida de forma incremental:
 * o percentual geral sai em O(1) a cada evento, em vez de somar o array inteiro.
 */
export class ProgressTracker {
    private readonly values: number[];
    private sum = 0;

    constructor(readonly count: number) {
        this.values = new Array(count).fill(0);
    }

    set(index: number, percent: number) {
        if (index < 0 || index >= this.count) return;
        const p = Math.min(100, Math.max(0, percent));
        this.sum += p - this.values[index];
        this.values[index] = p;
    }

    get(index: number): number {
        return this.values[index] ?? 0;
    }

    /** Percentual do job inteiro. */
    get overall(): number {
        return this.count ? this.sum / this.count : 0;
    }
}
