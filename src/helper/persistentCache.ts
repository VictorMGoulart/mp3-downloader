import fs from "node:fs";
import path from "node:path";
import type { TtlCache } from "./cache";

const VERSION = 1;
type Snapshot<V> = { version: number; entries: [string, V, number][] };

export type CachePersistence = {
    /** Grava agora (ex.: ao encerrar o servidor). */
    flush(): void;
    /** Para de observar o cache e cancela a gravação pendente. */
    stop(): void;
};

/**
 * Persiste um TtlCache num arquivo JSON:
 * - carrega na hora (entradas vencidas são descartadas; o tamanho máximo do cache vale);
 * - grava com atraso (`debounceMs`) após mudanças, juntando várias numa só escrita;
 * - escreve num temporário e renomeia, para nunca deixar um arquivo pela metade.
 * Falhas de leitura/escrita só geram aviso: o cache continua funcionando em memória.
 */
export function persistCache<V>(cache: TtlCache<V>, file: string, debounceMs = 5000): CachePersistence {
    try {
        const data = JSON.parse(fs.readFileSync(file, "utf8")) as Snapshot<V>;
        if (data?.version === VERSION && Array.isArray(data.entries)) {
            for (const entry of data.entries) {
                if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[2] !== "number") continue;
                cache.restore(entry[0], entry[1], entry[2]);
            }
        }
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            console.warn(`[cache] não foi possível ler ${file}: ${(err as Error).message}`);
        }
    }

    let timer: NodeJS.Timeout | null = null;
    const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        const tmp = `${file}.tmp`;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const snapshot: Snapshot<V> = { version: VERSION, entries: cache.entries() };
            fs.writeFileSync(tmp, JSON.stringify(snapshot));
            fs.renameSync(tmp, file);
        } catch (err) {
            console.warn(`[cache] não foi possível salvar ${file}: ${(err as Error).message}`);
            fs.rmSync(tmp, { force: true });
        }
    };

    cache.onChange = () => {
        if (timer) return;
        timer = setTimeout(flush, debounceMs);
        timer.unref();
    };

    return {
        flush,
        stop() {
            if (timer) clearTimeout(timer);
            timer = null;
            cache.onChange = undefined;
        },
    };
}
