import { describe, expect, it } from "vitest";
import { ProcessPool, poolLimits } from "./processPool";

const tick = () => new Promise((r) => setImmediate(r));

describe("ProcessPool", () => {
    it("respeita o teto de cada tipo e o global", async () => {
        const pool = new ProcessPool({ global: 3, download: 2, metadata: 2 });
        const d1 = await pool.acquire("download");
        await pool.acquire("download");
        let d3 = false;
        pool.acquire("download").then(() => (d3 = true));
        await pool.acquire("metadata");
        let m2 = false;
        pool.acquire("metadata").then(() => (m2 = true));
        await tick();
        expect(d3).toBe(false); // teto de downloads
        expect(m2).toBe(false); // teto global
        d1();
        await tick();
        expect(d3).toBe(true);
        expect(m2).toBe(false);
    });

    it("dá a vaga liberada primeiro a um download", async () => {
        const pool = new ProcessPool({ global: 1, download: 1, metadata: 1 });
        const first = await pool.acquire("metadata");
        const order: string[] = [];
        pool.acquire("metadata").then(() => order.push("metadata"));
        pool.acquire("download").then((release) => {
            order.push("download");
            release();
        });
        first();
        await tick();
        await tick();
        expect(order).toEqual(["download", "metadata"]);
    });

    it("release é idempotente", async () => {
        const pool = new ProcessPool({ global: 2, download: 2, metadata: 2 });
        const r = await pool.acquire("metadata");
        r();
        r();
        expect(pool.stats().active.metadata).toBe(0);
    });
});

describe("poolLimits", () => {
    it("padrão segue a fórmula antiga e reserva vaga para metadados", () => {
        expect(poolLimits({ maxConcurrentJobs: 1, downloadConcurrency: 3, topicLookupConcurrency: 4 })).toEqual({
            global: 5,
            download: 3,
            metadata: 5,
        });
    });

    it("YTDLP_MAX_PROCESSES limita tudo", () => {
        expect(poolLimits({ maxConcurrentJobs: 2, downloadConcurrency: 3, topicLookupConcurrency: 4, maxProcesses: 3 })).toEqual({
            global: 3,
            download: 2,
            metadata: 3,
        });
    });
});
