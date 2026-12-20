import crypto from "node:crypto";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { config, type AppConfig } from "../config";

/**
 * Pool de proxies do yt-dlp com disjuntor (circuit breaker) por proxy.
 *
 * - `acquire(scope)` empresta um proxy (lease). O link do áudio (googlevideo) vale só para o IP que
 *   fez a extração, então um lease vale para UMA tentativa inteira: nunca troque de IP no meio da faixa.
 * - `report(lease, outcome)` informa o resultado; falhas seguidas abrem o disjuntor e o proxy fica de
 *   molho por um tempo que dobra a cada nova abertura (5 → 10 → 20 … até 60 min).
 * - Com YTDLP_PROXY_SESSION_TEMPLATE, "trocar de IP" = gerar outro ID de sessão (sticky session).
 *
 * Credenciais nunca saem daqui sem máscara (logs, /api/status).
 */

export type ProxyOutcome =
    | "ok"
    | "bot"
    | "forbidden"
    | "ratelimited"
    | "proxy"
    | "network"
    | "extractor"
    | "pot"
    | "unavailable"
    | "fatal";

export type Lease = {
    /** ID estável do proxy no pool ("p1", "p2", "s1"...). */
    id: string;
    /** URL real (com credenciais). Só vai para arquivos 0600 e para o ProxyAgent — nunca para logs. */
    url: string;
    /** ID da sessão sticky (só com template). */
    sessionId?: string;
    maskedUrl: string;
    /** Todos os proxies estavam de molho: este foi o que sai primeiro (melhor que sair sem proxy). */
    degraded?: boolean;
    scope: string;
};

type BreakerState = "closed" | "open" | "half-open";

type Entry = {
    id: string;
    /** URL fixa ou template com {session}. */
    source: string;
    template: boolean;
    sessionId?: string;
    state: BreakerState;
    consecutiveFails: number;
    /** Quantas vezes o disjuntor abriu seguidas (define o tempo de molho). */
    trips: number;
    openUntil: number;
    /** Momento em que a sonda do estado meio-aberto saiu (0 = nenhuma). Sonda sem resposta expira. */
    probing: number;
    lastUsed: number;
    stats: {
        attempts: number;
        ok: number;
        bot: number;
        forbidden: number;
        ratelimited: number;
        proxyErrors: number;
        network: number;
        latencySum: number;
        latencyCount: number;
        health?: { ok: boolean; at: number; ms?: number };
    };
};

export type PoolOptions = Pick<
    AppConfig["proxy"],
    "urls" | "sessionTemplate" | "failsToOpen" | "cooldownMinMinutes" | "cooldownMaxMinutes" | "healthcheck"
>;

/** Resultados que indicam problema no proxy/IP (contam para abrir o disjuntor). */
const PROXY_FAULTS: ReadonlySet<ProxyOutcome> = new Set(["bot", "forbidden", "ratelimited", "proxy", "network"]);

/** Esconde usuário e senha: http://user:pass@host:1 → http://***:***@host:1. */
export function maskProxyUrl(raw: string): string {
    try {
        const u = new URL(raw.split("{session}").join("SESSION"));
        const auth = u.username || u.password ? `${u.username ? "***" : ""}${u.password ? ":***" : ""}@` : "";
        return `${u.protocol}//${auth}${u.host}`;
    } catch {
        return "<proxy inválido>";
    }
}

/** Remove credenciais de qualquer URL dentro de um texto (stderr do yt-dlp, mensagens de erro). */
export function maskSecrets(text: string): string {
    return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+(?::[^\s/@'"]*)?@/gi, "$1***:***@");
}

const newSessionId = () => crypto.randomBytes(6).toString("hex");

export class ProxyPool {
    private readonly entries: Entry[];
    private timer: NodeJS.Timeout | null = null;

    constructor(
        private readonly opts: PoolOptions,
        private readonly now: () => number = Date.now
    ) {
        const blankStats = (): Entry["stats"] => ({
            attempts: 0,
            ok: 0,
            bot: 0,
            forbidden: 0,
            ratelimited: 0,
            proxyErrors: 0,
            network: 0,
            latencySum: 0,
            latencyCount: 0,
        });
        const base = { state: "closed" as const, consecutiveFails: 0, trips: 0, openUntil: 0, probing: 0, lastUsed: 0 };
        this.entries = opts.urls.map((url, i) => ({ ...base, id: `p${i + 1}`, source: url, template: false, stats: blankStats() }));
        if (opts.sessionTemplate) {
            this.entries.push({
                ...base,
                id: "s1",
                source: opts.sessionTemplate,
                template: true,
                sessionId: newSessionId(),
                stats: blankStats(),
            });
        }
    }

    get size(): number {
        return this.entries.length;
    }

    get enabled(): boolean {
        return this.entries.length > 0;
    }

    /** Dá para sair por outro IP? (outro proxy, ou outra sessão do template). */
    canSwap(lease: Lease | null): boolean {
        if (!lease) return false;
        return this.entries.some((e) => e.template || e.id !== lease.id);
    }

    /**
     * Empresta o melhor proxy disponível. `exclude`: IDs a evitar (ex.: o que acabou de falhar).
     * Sem pool configurado retorna null (o yt-dlp sai direto).
     */
    acquire(scope: string, exclude: Iterable<string> = []): Lease | null {
        if (!this.entries.length) return null;
        const now = this.now();
        const skip = new Set(exclude);
        for (const e of this.entries) {
            if (e.state === "open" && now >= e.openUntil) e.state = "half-open";
        }
        // Sonda sem resposta (processo cancelado) há mais de 10 min não segura mais o proxy.
        for (const e of this.entries) if (e.probing && now - e.probing > 600_000) e.probing = 0;
        const usable = (e: Entry) => e.state === "closed" || (e.state === "half-open" && !e.probing);
        const byLru = (a: Entry, b: Entry) => a.lastUsed - b.lastUsed;
        // 1) fechados fora da lista de exclusão; 2) meio-abertos (sonda); 3) qualquer um, inclusive excluídos
        //    (um template excluído ainda serve: troca de sessão = troca de IP).
        const pick =
            this.entries.filter((e) => e.state === "closed" && !skip.has(e.id)).sort(byLru)[0] ??
            this.entries.filter((e) => e.state === "half-open" && !e.probing && !skip.has(e.id)).sort(byLru)[0] ??
            this.entries.filter((e) => e.template && usable(e)).sort(byLru)[0] ??
            this.entries.filter(usable).sort(byLru)[0];

        let degraded = false;
        let entry = pick;
        if (!entry) {
            // Todos de molho: usa o que volta primeiro em vez de sair pelo IP do servidor.
            entry = [...this.entries].sort((a, b) => a.openUntil - b.openUntil)[0];
            degraded = true;
        }
        if (entry.template && skip.has(entry.id)) this.rotate(entry);
        if (entry.state === "half-open") entry.probing = now;
        entry.lastUsed = now;
        entry.stats.attempts++;
        return this.leaseFor(entry, scope, degraded);
    }

    /** Registra o resultado de uma tentativa feita com `lease`. */
    report(lease: Lease | null, outcome: ProxyOutcome, latencyMs?: number): void {
        if (!lease) return;
        const e = this.entries.find((x) => x.id === lease.id);
        if (!e) return;
        // Resultado de uma sessão antiga do template: o IP já mudou, não mexe no disjuntor.
        if (e.template && lease.sessionId !== e.sessionId && outcome !== "proxy") return;

        const s = e.stats;
        if (outcome === "ok") s.ok++;
        else if (outcome === "bot") s.bot++;
        else if (outcome === "forbidden") s.forbidden++;
        else if (outcome === "ratelimited") s.ratelimited++;
        else if (outcome === "proxy") s.proxyErrors++;
        else if (outcome === "network") s.network++;
        if (latencyMs !== undefined && outcome === "ok") {
            s.latencySum += latencyMs;
            s.latencyCount++;
        }

        if (outcome === "ok") {
            e.state = "closed";
            e.consecutiveFails = 0;
            e.trips = 0;
            e.probing = 0;
            return;
        }
        if (!PROXY_FAULTS.has(outcome)) {
            // Problema do vídeo/extrator, não do proxy: só libera a sonda.
            e.probing = 0;
            return;
        }

        // Template: bloqueio/403/429 → próxima tentativa já sai por outro IP.
        if (e.template && outcome !== "proxy" && outcome !== "network") this.rotate(e);

        e.consecutiveFails++;
        const tripNow = outcome === "ratelimited" || e.state === "half-open" || e.consecutiveFails >= this.opts.failsToOpen;
        e.probing = 0;
        if (tripNow) this.trip(e, outcome);
    }

    /** Troca o IP de um template (novo ID de sessão). Proxies fixos não mudam. */
    rotate(e: Entry): void {
        if (e.template) e.sessionId = newSessionId();
    }

    private trip(e: Entry, reason: ProxyOutcome) {
        e.trips++;
        const minutes = Math.min(this.opts.cooldownMinMinutes * 2 ** (e.trips - 1), this.opts.cooldownMaxMinutes);
        e.state = "open";
        e.openUntil = this.now() + minutes * 60_000;
        e.consecutiveFails = 0;
        console.warn(`[proxy] ${e.id} (${maskProxyUrl(e.source)}) fora de uso por ${minutes} min (${reason})`);
    }

    private leaseFor(e: Entry, scope: string, degraded: boolean): Lease {
        const url = e.template ? e.source.split("{session}").join(e.sessionId ?? newSessionId()) : e.source;
        return { id: e.id, url, sessionId: e.sessionId, maskedUrl: maskProxyUrl(e.source), degraded: degraded || undefined, scope };
    }

    // ---------- Checagem de saúde ----------

    /**
     * Testa a conectividade de cada proxy HTTP(S) (GET youtube.com/generate_204, 10 s).
     * Falha conta como erro de proxy; sucesso só registra (não fecha disjuntor aberto por bloqueio).
     */
    async checkHealth(fetcher: (url: string) => Promise<number> = probeThroughProxy): Promise<void> {
        await Promise.all(
            this.entries.map(async (e) => {
                const lease = this.leaseFor(e, "health", false);
                if (!/^https?:/i.test(lease.url)) return; // SOCKS: sem cliente de teste
                const started = this.now();
                let ok = false;
                try {
                    const status = await fetcher(lease.url);
                    ok = status === 204 || status === 200;
                } catch {
                    ok = false;
                }
                e.stats.health = { ok, at: this.now(), ms: ok ? this.now() - started : undefined };
                if (!ok && e.state !== "open") this.report(lease, "proxy");
            })
        );
    }

    startHealthChecks(intervalMs = 120_000): void {
        if (!this.opts.healthcheck || !this.entries.length || this.timer) return;
        this.timer = setInterval(() => void this.checkHealth().catch(() => {}), intervalMs);
        this.timer.unref();
    }

    stopHealthChecks(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    // ---------- Estatísticas ----------

    /** Para /api/status. `detailed=false` (produção): só contagens agregadas, sem IDs nem hosts. */
    stats(detailed: boolean) {
        const now = this.now();
        const state = (e: Entry): BreakerState => (e.state === "open" && now >= e.openUntil ? "half-open" : e.state);
        const sum = (k: Exclude<keyof Entry["stats"], "health">) => this.entries.reduce((a, e) => a + e.stats[k], 0);
        const aggregate = {
            total: this.entries.length,
            closed: this.entries.filter((e) => state(e) === "closed").length,
            open: this.entries.filter((e) => state(e) === "open").length,
            halfOpen: this.entries.filter((e) => state(e) === "half-open").length,
            attempts: sum("attempts"),
            ok: sum("ok"),
            bot: sum("bot"),
            forbidden: sum("forbidden"),
            ratelimited: sum("ratelimited"),
            proxyErrors: sum("proxyErrors"),
        };
        if (!detailed) return aggregate;
        return {
            ...aggregate,
            proxies: this.entries.map((e) => ({
                id: e.id,
                proxy: maskProxyUrl(e.source),
                state: state(e),
                openForSec: state(e) === "open" ? Math.ceil((e.openUntil - now) / 1000) : 0,
                attempts: e.stats.attempts,
                ok: e.stats.ok,
                bot: e.stats.bot,
                forbidden: e.stats.forbidden,
                ratelimited: e.stats.ratelimited,
                proxyErrors: e.stats.proxyErrors,
                network: e.stats.network,
                avgLatencyMs: e.stats.latencyCount ? Math.round(e.stats.latencySum / e.stats.latencyCount) : null,
                health: e.stats.health ?? null,
            })),
        };
    }
}

async function probeThroughProxy(proxyUrl: string): Promise<number> {
    const agent = new ProxyAgent(proxyUrl);
    try {
        const res = await undiciFetch("https://www.youtube.com/generate_204", {
            dispatcher: agent,
            signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel();
        return res.status;
    } finally {
        void agent.close().catch(() => {});
    }
}

let shared: ProxyPool | undefined;
/** Pool único da aplicação (criado sob demanda a partir da config). */
export function proxyPool(): ProxyPool {
    shared ??= new ProxyPool(config.proxy);
    return shared;
}
