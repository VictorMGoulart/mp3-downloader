import type { NextFunction, Request, Response } from "express";

/** IP do visitante: o cabeçalho do proxy da frente (se configurado) ou o `req.ip` do Express. */
export function clientIp(req: Pick<Request, "ip" | "headers">, header = ""): string {
    const fromHeader = header ? req.headers[header] : undefined;
    const value = Array.isArray(fromHeader) ? fromHeader[0] : fromHeader;
    return value?.trim() || req.ip || "unknown";
}

/**
 * Chave de limite para um IP. IPv6 é agrupado por /64: um único cliente costuma ter a sub-rede
 * inteira (2^64 endereços) e poderia trocar de IP a cada requisição. IPv4 mapeado (::ffff:1.2.3.4) vira IPv4.
 */
export function ipBucket(ip: string): string {
    const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
    const mapped = raw.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return mapped[1];
    if (!raw.includes(":")) return raw;

    let groups: string[];
    if (raw.includes("::")) {
        const [head, tail] = raw.split("::", 2);
        const h = head ? head.split(":") : [];
        const t = tail ? tail.split(":") : [];
        // IPv4 embutido no fim conta como dois grupos
        const tailGroups = t.length && t[t.length - 1].includes(".") ? t.length + 1 : t.length;
        groups = [...h, ...Array(Math.max(0, 8 - h.length - tailGroups)).fill("0"), ...t];
    } else {
        groups = raw.split(":");
    }
    if (groups.length < 4 || groups.slice(0, 4).some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return raw;
    return `${groups
        .slice(0, 4)
        .map((g) => g.replace(/^0+(?=.)/, ""))
        .join(":")}::/64`;
}

/**
 * Rate limit em memória por IP (janela fixa). Suficiente para uma instância única;
 * com várias réplicas, troque por um store compartilhado (ex.: Redis).
 */
export function createRateLimiter(
    max: number,
    windowMs: number,
    now: () => number = Date.now,
    keyOf: (req: Request) => string = (req) => ipBucket(clientIp(req))
) {
    const hits = new Map<string, { count: number; resetAt: number }>();

    const sweep = setInterval(() => {
        const t = now();
        for (const [key, entry] of hits) if (entry.resetAt <= t) hits.delete(key);
    }, Math.min(windowMs, 60_000));
    sweep.unref?.();

    function check(key: string): { allowed: boolean; retryAfterSec: number } {
        if (max <= 0) return { allowed: true, retryAfterSec: 0 };
        const t = now();
        let entry = hits.get(key);
        if (!entry || entry.resetAt <= t) {
            entry = { count: 0, resetAt: t + windowMs };
            hits.set(key, entry);
        }
        entry.count++;
        return { allowed: entry.count <= max, retryAfterSec: Math.ceil((entry.resetAt - t) / 1000) };
    }

    function middleware(req: Request, res: Response, next: NextFunction) {
        const { allowed, retryAfterSec } = check(keyOf(req));
        if (allowed) return next();
        res.setHeader("Retry-After", String(retryAfterSec));
        res.status(429).json({ error: "Muitas requisições. Tente novamente em alguns minutos." });
    }

    return { check, middleware };
}

/**
 * Cota diária por IP contada em faixas (não em requisições): um download de 200 faixas gasta 200.
 * Janela de 24 h a partir do primeiro uso. Em memória, como o rate limit.
 */
export function createDailyQuota(max: number, now: () => number = Date.now, windowMs = 24 * 3_600_000) {
    const used = new Map<string, { count: number; resetAt: number }>();

    const sweep = setInterval(() => {
        const t = now();
        for (const [key, entry] of used) if (entry.resetAt <= t) used.delete(key);
    }, 10 * 60_000);
    sweep.unref?.();

    /** Consome `amount` faixas se couberem na cota; senão não consome nada. */
    function consume(key: string, amount: number): { allowed: boolean; remaining: number; retryAfterSec: number } {
        if (max <= 0) return { allowed: true, remaining: Infinity, retryAfterSec: 0 };
        const t = now();
        let entry = used.get(key);
        if (!entry || entry.resetAt <= t) {
            entry = { count: 0, resetAt: t + windowMs };
            used.set(key, entry);
        }
        const retryAfterSec = Math.ceil((entry.resetAt - t) / 1000);
        if (entry.count + amount > max) return { allowed: false, remaining: max - entry.count, retryAfterSec };
        entry.count += amount;
        return { allowed: true, remaining: max - entry.count, retryAfterSec };
    }

    /** Devolve faixas consumidas (ex.: o job nem chegou a começar). */
    function refund(key: string, amount: number) {
        const entry = used.get(key);
        if (entry) entry.count = Math.max(0, entry.count - amount);
    }

    return { consume, refund };
}

/** Conta conexões abertas por chave (ex.: SSE por IP). */
export function createConnectionCounter(max: number) {
    const open = new Map<string, number>();
    return {
        /** Reserva uma vaga; retorna a função que a libera (idempotente) ou null se a chave já está no limite. */
        acquire(key: string): (() => void) | null {
            const n = open.get(key) ?? 0;
            if (n >= max) return null;
            open.set(key, n + 1);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                const left = (open.get(key) ?? 1) - 1;
                if (left <= 0) open.delete(key);
                else open.set(key, left);
            };
        },
        count: (key: string) => open.get(key) ?? 0,
    };
}
