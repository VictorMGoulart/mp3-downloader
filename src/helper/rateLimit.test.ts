import { describe, expect, it } from "vitest";
import { clientIp, createConnectionCounter, createDailyQuota, createRateLimiter, ipBucket } from "./rateLimit";

describe("createRateLimiter", () => {
    it("bloqueia após o limite e libera na próxima janela", () => {
        let t = 0;
        const { check } = createRateLimiter(2, 1000, () => t);
        expect(check("ip").allowed).toBe(true);
        expect(check("ip").allowed).toBe(true);
        const blocked = check("ip");
        expect(blocked.allowed).toBe(false);
        expect(blocked.retryAfterSec).toBe(1);
        expect(check("outro").allowed).toBe(true);
        t = 1000;
        expect(check("ip").allowed).toBe(true);
    });

    it("max 0 desativa", () => {
        const { check } = createRateLimiter(0, 1000);
        for (let i = 0; i < 100; i++) expect(check("ip").allowed).toBe(true);
    });
});

describe("clientIp", () => {
    const req = (ip: string | undefined, headers: Record<string, string | string[]> = {}) =>
        ({ ip, headers }) as Parameters<typeof clientIp>[0];

    it("usa req.ip quando não há cabeçalho configurado", () => {
        expect(clientIp(req("10.0.0.1", { "cf-connecting-ip": "1.2.3.4" }))).toBe("10.0.0.1");
    });

    it("usa o cabeçalho do proxy quando configurado", () => {
        expect(clientIp(req("10.0.0.1", { "cf-connecting-ip": " 1.2.3.4 " }), "cf-connecting-ip")).toBe("1.2.3.4");
        expect(clientIp(req("10.0.0.1", { "cf-connecting-ip": ["5.6.7.8", "9.9.9.9"] }), "cf-connecting-ip")).toBe("5.6.7.8");
    });

    it("cai para req.ip se o cabeçalho não vier", () => {
        expect(clientIp(req("10.0.0.1"), "cf-connecting-ip")).toBe("10.0.0.1");
        expect(clientIp(req(undefined), "cf-connecting-ip")).toBe("unknown");
    });

    it("o rate limit separa visitantes pelo IP do cabeçalho", () => {
        const limiter = createRateLimiter(1, 60_000, () => 0, (r) => clientIp(r, "cf-connecting-ip"));
        const next = () => {};
        const res = () => {
            const r = { statusCode: 200, setHeader() {}, status(c: number) { r.statusCode = c; return r; }, json() { return r; } };
            return r;
        };
        const a = res(), b = res(), c = res();
        limiter.middleware(req("10.0.0.1", { "cf-connecting-ip": "1.1.1.1" }) as never, a as never, next);
        limiter.middleware(req("10.0.0.1", { "cf-connecting-ip": "2.2.2.2" }) as never, b as never, next);
        limiter.middleware(req("10.0.0.1", { "cf-connecting-ip": "1.1.1.1" }) as never, c as never, next);
        expect([a.statusCode, b.statusCode, c.statusCode]).toEqual([200, 200, 429]);
    });
});

describe("ipBucket", () => {
    it("mantém IPv4 e converte IPv4 mapeado", () => {
        expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
        expect(ipBucket("::ffff:203.0.113.9")).toBe("203.0.113.9");
    });

    it("agrupa IPv6 por /64", () => {
        const a = ipBucket("2001:db8:abcd:12:1111:2222:3333:4444");
        expect(a).toBe("2001:db8:abcd:12::/64");
        expect(ipBucket("2001:0db8:abcd:0012::1")).toBe(a);
        expect(ipBucket("2001:DB8:ABCD:12:ffff::")).toBe(a);
        expect(ipBucket("2001:db8:abcd:13::1")).not.toBe(a);
    });

    it("expande :: no começo e ignora zona", () => {
        expect(ipBucket("::1")).toBe("0:0:0:0::/64");
        expect(ipBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
        expect(ipBucket("2001:db8::")).toBe("2001:db8:0:0::/64");
    });

    it("valor desconhecido passa como está", () => {
        expect(ipBucket("unknown")).toBe("unknown");
    });
});

describe("createDailyQuota", () => {
    it("conta faixas e não consome quando estoura", () => {
        let t = 0;
        const q = createDailyQuota(10, () => t, 1000);
        expect(q.consume("ip", 6)).toMatchObject({ allowed: true, remaining: 4 });
        const denied = q.consume("ip", 5);
        expect(denied).toMatchObject({ allowed: false, remaining: 4, retryAfterSec: 1 });
        expect(q.consume("ip", 4).allowed).toBe(true);
        expect(q.consume("outro", 10).allowed).toBe(true);
        t = 1000;
        expect(q.consume("ip", 10).allowed).toBe(true);
    });

    it("refund devolve faixas", () => {
        const q = createDailyQuota(5);
        q.consume("ip", 5);
        q.refund("ip", 2);
        expect(q.consume("ip", 2).allowed).toBe(true);
    });

    it("max 0 desativa", () => {
        expect(createDailyQuota(0).consume("ip", 1_000_000).allowed).toBe(true);
    });
});

describe("createConnectionCounter", () => {
    it("limita conexões por chave e libera uma vez só", () => {
        const c = createConnectionCounter(2);
        const r1 = c.acquire("ip")!;
        const r2 = c.acquire("ip")!;
        expect(c.acquire("ip")).toBeNull();
        expect(c.acquire("outro")).not.toBeNull();
        r1();
        r1();
        expect(c.count("ip")).toBe(1);
        expect(c.acquire("ip")).not.toBeNull();
        r2();
    });
});
