import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TtlCache } from "./cache";
import { persistCache } from "./persistentCache";
import { removeQuietly } from "./fsRetry";

describe("persistCache", () => {
    let dir: string;
    let file: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp3cache-"));
        file = path.join(dir, "cache.json");
    });
    afterEach(() => {
        vi.useRealTimers();
        removeQuietly(dir);
    });

    it("grava com atraso e recarrega mantendo a expiração", () => {
        vi.useFakeTimers();
        let t = 1000;
        const a = new TtlCache<{ n: number }>(10, 500, () => t);
        persistCache(a, file, 100);
        a.set("x", { n: 1 });
        a.set("y", { n: 2 });
        expect(fs.existsSync(file)).toBe(false);
        vi.advanceTimersByTime(100);
        expect(fs.existsSync(file)).toBe(true);

        t = 1400;
        const b = new TtlCache<{ n: number }>(10, 500, () => t);
        persistCache(b, file, 100);
        expect(b.get("x")).toEqual({ n: 1 });
        t = 1500; // expiração original (1000 + 500), não a do momento da carga
        expect(b.get("y")).toBeUndefined();
    });

    it("descarta vencidas e respeita o tamanho máximo na carga", () => {
        const now = 10_000;
        fs.writeFileSync(
            file,
            JSON.stringify({
                version: 1,
                entries: [
                    ["old", 1, now - 1],
                    ["a", 2, now + 100],
                    ["b", 3, now + 100],
                    ["c", 4, now + 100],
                ],
            })
        );
        const c = new TtlCache<number>(2, 1000, () => now);
        persistCache(c, file);
        expect(c.size).toBe(2);
        expect(c.get("old")).toBeUndefined();
        expect(c.get("a")).toBeUndefined(); // o menos recente saiu
        expect(c.get("c")).toBe(4);
    });

    it("arquivo corrompido não impede o cache de funcionar", () => {
        fs.writeFileSync(file, "{nada");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const c = new TtlCache<number>(2, 1000);
        const p = persistCache(c, file);
        expect(warn).toHaveBeenCalled();
        c.set("a", 1);
        p.flush();
        expect(JSON.parse(fs.readFileSync(file, "utf8")).entries[0].slice(0, 2)).toEqual(["a", 1]);
        p.stop();
        warn.mockRestore();
    });
});
