import fs from "node:fs";
import { metrics, type Stage } from "./metrics";

export type { Stage } from "./metrics";

export type StageEvent = {
    stage: Stage;
    durationMs: number;
    ok: boolean;
    /** Tentativa (1 = primeira) — só em downloads. */
    attempt?: number;
    /** Tamanho do arquivo gerado (MP3 ou ZIP). */
    bytes?: number;
    /** Quantidade de itens da etapa (faixas da lista, alvos do lote de metadados). */
    items?: number;
};

let output: (line: string) => void = (line) => process.stdout.write(line + "\n");
let enabled = process.env.NODE_ENV !== "test";

/** Troca o destino dos logs (testes). */
export function setLogOutput(fn: ((line: string) => void) | null) {
    enabled = fn !== null;
    if (fn) output = fn;
}

/**
 * Registra o fim de uma etapa: uma linha JSON no stdout (fácil de filtrar com jq/Loki)
 * e os agregados de /metrics. Sem dados do usuário (títulos, URLs, IPs).
 */
export function logStage(event: StageEvent): void {
    const durationMs = Math.round(event.durationMs);
    metrics.stage(event.stage, durationMs, event.ok);
    if (!enabled) return;
    const line: Record<string, unknown> = { ts: new Date().toISOString(), level: event.ok ? "info" : "warn", ...event, durationMs };
    for (const k of Object.keys(line)) if (line[k] === undefined) delete line[k];
    output(JSON.stringify(line));
}

/** Tamanho de um arquivo, ou undefined se não existir. */
export function fileSize(file: string): number | undefined {
    try {
        return fs.statSync(file).size;
    } catch {
        return undefined;
    }
}
