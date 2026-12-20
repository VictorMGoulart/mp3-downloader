import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProxyPool, maskProxyUrl, maskSecrets, type PoolOptions } from "./proxyPool";

const opts = (o: Partial<PoolOptions> = {}): PoolOptions => ({
    urls: [],
    sessionTemplate: undefined,
    failsToOpen: 3,
    cooldownMinMinutes: 5,
    cooldownMaxMinutes: 60,
    healthcheck: false,
    ...o,
});

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const MIN = 60_000;

describe("máscara de credenciais", () => {
    it("esconde usuário e senha", () => {
        expect(maskProxyUrl("http://user:pass@host.example:8080")).toBe("http://***:***@host.example:8080");
        expect(maskProxyUrl("socks5://host:1080")).toBe("socks5://host:1080");
        expect(maskProxyUrl("http://user-session-{session}:pw@gw:1")).toBe("http://***:***@gw:1");
    });

    it("limpa URLs com credenciais dentro de textos", () => {
        expect(maskSecrets("Unable to connect to proxy http://u:secret@h:1 (x)")).toBe("Unable to connect to proxy http://***:***@h:1 (x)");
        expect(maskSecrets("ERROR: https://www.youtube.com/watch?v=x")).toBe("ERROR: https://www.youtube.com/watch?v=x");
    });
});

describe("ProxyPool", () => {
    it("sem proxies, acquire retorna null e report é ignorado", () => {
        const pool = new ProxyPool(opts());
        expect(pool.enabled).toBe(false);
        expect(pool.acquire("download")).toBeNull();
        expect(() => pool.report(null, "bot")).not.toThrow();
    });

    it("distribui entre proxies (o menos usado primeiro) e mascara a URL", () => {
        const pool = new ProxyPool(opts({ urls: ["http://a:pw@h1:1", "http://b:pw@h2:2"] }));
        const l1 = pool.acquire("download")!;
        vi.advanceTimersByTime(1);
        const l2 = pool.acquire("download")!;
        expect([l1.id, l2.id]).toEqual(["p1", "p2"]);
        expect(l1.url).toBe("http://a:pw@h1:1");
        expect(l1.maskedUrl).toBe("http://***:***@h1:1");
    });

    it("exclude escolhe outro proxy", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1", "http://h2:2"] }));
        expect(pool.acquire("d", ["p1"])!.id).toBe("p2");
        expect(pool.canSwap(pool.acquire("d"))).toBe(true);
    });

    it("abre o disjuntor após N falhas, com molho exponencial e sonda meio-aberta", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1", "http://h2:2"] }));
        const p1 = () => ({ id: "p1", url: "http://h1:1", maskedUrl: "", scope: "t" });
        for (let i = 0; i < 3; i++) pool.report(p1(), "bot");
        expect(pool.stats(true).proxies!.find((p) => p.id === "p1")!.state).toBe("open");
        // Enquanto aberto, só o p2 é usado
        expect(pool.acquire("d")!.id).toBe("p2");
        expect(pool.acquire("d")!.id).toBe("p2");

        vi.advanceTimersByTime(5 * MIN);
        const probe = pool.acquire("d", ["p2"])!;
        expect(probe.id).toBe("p1");
        // Sonda falhou: volta a abrir por 10 min (dobrou)
        pool.report(probe, "bot");
        vi.advanceTimersByTime(9 * MIN);
        expect(pool.stats(true).proxies!.find((p) => p.id === "p1")!.state).toBe("open");
        vi.advanceTimersByTime(1 * MIN);
        const probe2 = pool.acquire("d", ["p2"])!;
        expect(probe2.id).toBe("p1");
        pool.report(probe2, "ok", 1200);
        const st = pool.stats(true).proxies!.find((p) => p.id === "p1")!;
        expect(st.state).toBe("closed");
        expect(st.avgLatencyMs).toBe(1200);
    });

    it("molho para em 60 min", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1"], failsToOpen: 1 }));
        for (let i = 0; i < 6; i++) {
            const l = pool.acquire("d")!;
            pool.report(l, "proxy");
            vi.advanceTimersByTime(61 * MIN);
        }
        const l = pool.acquire("d")!;
        pool.report(l, "proxy");
        expect(pool.stats(true).proxies![0].openForSec).toBe(3600);
    });

    it("429 abre o disjuntor na hora", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1", "http://h2:2"] }));
        pool.report(pool.acquire("d")!, "ratelimited");
        expect(pool.stats(false)).toMatchObject({ open: 1, closed: 1, ratelimited: 1 });
    });

    it("erros do vídeo/extrator não contam contra o proxy; ok zera a sequência", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1"] }));
        for (const o of ["unavailable", "extractor", "pot", "fatal"] as const) pool.report(pool.acquire("d")!, o);
        pool.report(pool.acquire("d")!, "bot");
        pool.report(pool.acquire("d")!, "bot");
        pool.report(pool.acquire("d")!, "ok");
        pool.report(pool.acquire("d")!, "bot");
        pool.report(pool.acquire("d")!, "bot");
        expect(pool.stats(false).open).toBe(0);
    });

    it("todos de molho: usa o que volta primeiro, marcado como degradado", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1"], failsToOpen: 1 }));
        pool.report(pool.acquire("d")!, "proxy");
        const l = pool.acquire("d")!;
        expect(l.id).toBe("p1");
        expect(l.degraded).toBe(true);
    });

    it("template: cada sessão é um IP; bloqueio troca a sessão", () => {
        const pool = new ProxyPool(opts({ sessionTemplate: "http://user-session-{session}:pw@gw:7777" }));
        const a = pool.acquire("d")!;
        expect(a.url).toMatch(/^http:\/\/user-session-[0-9a-f]{12}:pw@gw:7777$/);
        expect(a.maskedUrl).toBe("http://***:***@gw:7777");
        // Mesma sessão enquanto funciona (IP estável entre faixas)
        expect(pool.acquire("d")!.sessionId).toBe(a.sessionId);
        pool.report(a, "bot");
        const b = pool.acquire("d")!;
        expect(b.sessionId).not.toBe(a.sessionId);
        // Resultado atrasado da sessão antiga não pesa na nova
        pool.report(a, "bot");
        pool.report(a, "bot");
        expect(pool.stats(false).open).toBe(0);
        // Trocar explicitamente (exclude) também gera outra sessão
        expect(pool.canSwap(b)).toBe(true);
        expect(pool.acquire("d", [b.id])!.sessionId).not.toBe(b.sessionId);
    });

    it("canSwap é falso com um único proxy fixo", () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1"] }));
        expect(pool.canSwap(pool.acquire("d"))).toBe(false);
        expect(pool.canSwap(null)).toBe(false);
    });

    it("stats em produção não expõem hosts", () => {
        const pool = new ProxyPool(opts({ urls: ["http://u:p@h1:1"] }));
        pool.report(pool.acquire("d")!, "ok");
        const s = pool.stats(false);
        expect(s).toEqual({ total: 1, closed: 1, open: 0, halfOpen: 0, attempts: 1, ok: 1, bot: 0, forbidden: 0, ratelimited: 0, proxyErrors: 0 });
        expect(JSON.stringify(pool.stats(true))).not.toContain("u:p");
    });

    it("checagem de saúde: falha conta como erro de proxy; SOCKS é pulado", async () => {
        const pool = new ProxyPool(opts({ urls: ["http://h1:1", "socks5://h2:2"], failsToOpen: 1 }));
        const fetcher = vi.fn(async (url: string) => {
            if (url.includes("h1")) throw new Error("connect ECONNREFUSED");
            return 204;
        });
        await pool.checkHealth(fetcher);
        expect(fetcher).toHaveBeenCalledTimes(1);
        const st = pool.stats(true).proxies!;
        expect(st[0]).toMatchObject({ state: "open", proxyErrors: 1, health: { ok: false } });
        expect(st[1].health).toBeNull();
    });

    it("checagem periódica só liga com healthcheck e usa timer unref", async () => {
        const off = new ProxyPool(opts({ urls: ["http://h1:1"] }));
        off.startHealthChecks(1000);
        expect(vi.getTimerCount()).toBe(0);

        const pool = new ProxyPool(opts({ urls: ["http://h1:1"], healthcheck: true }));
        const spy = vi.spyOn(pool, "checkHealth").mockResolvedValue();
        pool.startHealthChecks(120_000);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(240_000);
        expect(spy).toHaveBeenCalledTimes(2);
        pool.stopHealthChecks();
        expect(vi.getTimerCount()).toBe(0);
    });
});
