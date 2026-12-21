/**
 * Configuração central da aplicação.
 *
 * Todas as variáveis de ambiente são lidas e validadas aqui — o resto do código
 * importa `config` em vez de acessar `process.env` diretamente.
 * Veja `.env.example` para a lista completa e documentação de cada variável.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

// ---------- Parsers ----------
function str(env: Env, key: string, fallback: string): string;
function str(env: Env, key: string): string | undefined;
function str(env: Env, key: string, fallback?: string): string | undefined {
    const v = env[key]?.trim();
    return v ? v : fallback;
}

function int(env: Env, key: string, fallback: number, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}): number {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new ConfigError(`${key} deve ser um inteiro entre ${min} e ${max} (recebido: "${raw}")`);
    }
    return n;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
    const raw = env[key]?.trim().toLowerCase();
    if (!raw) return fallback;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    throw new ConfigError(`${key} deve ser true/false (recebido: "${env[key]}")`);
}

function list(env: Env, key: string): string[] {
    return (env[key] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

/** Esquemas de proxy aceitos pelo yt-dlp. */
const PROXY_SCHEMES = /^(https?|socks5h?):$/i;

function validateProxyUrl(key: string, raw: string): string {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new ConfigError(`${key}: URL de proxy inválida (esperado http://, https:// ou socks5://)`);
    }
    if (!PROXY_SCHEMES.test(url.protocol) || !url.hostname) {
        throw new ConfigError(`${key}: proxy deve ser http://, https:// ou socks5:// (recebido: "${url.protocol}")`);
    }
    return raw;
}

/** Lê a lista de proxies: YTDLP_PROXY (um), YTDLP_PROXIES (vírgulas) e YTDLP_PROXIES_FILE (um por linha, # comenta). */
function proxyList(env: Env, cwd: string): string[] {
    const urls = [...list(env, "YTDLP_PROXY"), ...list(env, "YTDLP_PROXIES")];
    const file = str(env, "YTDLP_PROXIES_FILE");
    if (file) {
        const full = path.resolve(cwd, file);
        if (!fs.existsSync(full)) throw new ConfigError(`YTDLP_PROXIES_FILE aponta para um arquivo inexistente: ${file}`);
        for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
            const entry = line.replace(/#.*$/, "").trim();
            if (entry) urls.push(entry);
        }
    }
    return [...new Set(urls.map((u) => validateProxyUrl("YTDLP_PROXIES", u)))];
}

/** Divide argumentos extras respeitando aspas simples/duplas: `--foo "a b" --bar` → ["--foo","a b","--bar"]. */
export function splitArgs(raw: string | undefined): string[] {
    if (!raw) return [];
    const out: string[] = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) out.push(m[1] ?? m[2] ?? m[3]);
    return out;
}

// ---------- Schema ----------
export type AppConfig = ReturnType<typeof buildConfig>;

export function buildConfig(env: Env = process.env, cwd = process.cwd()) {
    const nodeEnv = str(env, "NODE_ENV", "development");
    const isProd = nodeEnv === "production";
    const dataDir = path.resolve(cwd, str(env, "DATA_DIR", isProd ? path.join(os.tmpdir(), "mp3-downloader") : "tmp_downloads"));

    const config = {
        env: nodeEnv,
        isProd,
        server: {
            host: str(env, "HOST", "0.0.0.0"),
            port: int(env, "PORT", 3000, { min: 1, max: 65535 }),
            /** Necessário atrás de proxy reverso (Render, Railway, Fly, Nginx) para pegar o IP real no rate limit. */
            trustProxy: bool(env, "TRUST_PROXY", isProd),
            /**
             * Cabeçalho com o IP do visitante posto pelo proxy da frente (ex.: "cf-connecting-ip" na Cloudflare).
             * Só use se TODO o tráfego passar por esse proxy; senão o visitante consegue forjar o IP.
             */
            clientIpHeader: (str(env, "CLIENT_IP_HEADER") ?? "").toLowerCase(),
            /** Origens liberadas para CORS. Vazio = só mesma origem (recomendado quando o front é servido pelo próprio servidor). */
            corsOrigins: list(env, "CORS_ORIGINS"),
            publicDir: path.resolve(__dirname, "../public"),
        },
        storage: {
            dataDir,
            jobTtlMinutes: int(env, "JOB_TTL_MINUTES", 60, { min: 1 }),
        },
        limits: {
            /** Músicas por download. 0 = sem limite. */
            maxTracksPerJob: int(env, "MAX_TRACKS_PER_JOB", 0, { min: 0 }),
            /** Faixas lidas de uma playlist. 0 = sem limite. */
            maxPlaylistItems: int(env, "MAX_PLAYLIST_ITEMS", 0, { min: 0 }),
            maxConcurrentJobs: int(env, "MAX_CONCURRENT_JOBS", 2, { min: 1 }),
            /** Downloads esperando na fila quando todos os slots estão ocupados. 0 = recusa na hora (503). */
            maxQueuedJobs: int(env, "MAX_QUEUED_JOBS", 10, { min: 0, max: 1000 }),
            /** Requisições por IP por janela em /api/playlist e /api/download. 0 desativa. */
            rateLimitPerWindow: int(env, "RATE_LIMIT_MAX", isProd ? 20 : 0, { min: 0 }),
            rateLimitWindowMinutes: int(env, "RATE_LIMIT_WINDOW_MINUTES", 15, { min: 1 }),
            /** Espaço livre mínimo em DATA_DIR para aceitar e continuar downloads. 0 desativa. */
            minFreeDiskMb: int(env, "MIN_FREE_DISK_MB", isProd ? 2048 : 0, { min: 0 }),
            /** Duração máxima (segundos) de cada faixa baixada. 0 = sem limite. Evita mixes de horas. */
            maxVideoDurationSeconds: int(env, "MAX_VIDEO_DURATION_SECONDS", isProd ? 1200 : 0, { min: 0 }),
            /** Faixas que cada IP pode baixar em 24 h. 0 = sem limite. */
            dailyTrackQuotaPerIp: int(env, "DAILY_TRACK_QUOTA_PER_IP", isProd ? 300 : 0, { min: 0 }),
            /** Cancela o download se ninguém acompanha o progresso (aba fechada) por esse tempo. 0 desativa. */
            abandonedJobMinutes: int(env, "ABANDONED_JOB_MINUTES", 10, { min: 0 }),
            /** Conexões simultâneas de progresso (SSE). */
            maxSseClientsPerJob: int(env, "MAX_SSE_CLIENTS_PER_JOB", 3, { min: 1 }),
            maxSseClientsPerIp: int(env, "MAX_SSE_CLIENTS_PER_IP", 10, { min: 1 }),
        },
        turnstile: {
            /** Cloudflare Turnstile (anti-robô). Com a chave secreta definida, /api/download exige o token. */
            siteKey: str(env, "TURNSTILE_SITE_KEY"),
            secretKey: str(env, "TURNSTILE_SECRET_KEY"),
        },
        ytdlp: {
            bin: str(env, "YTDLP_PATH", "yt-dlp"),
            ffmpegLocation: str(env, "FFMPEG_LOCATION"),
            /**
             * Servidor de PO tokens (bgutil-ytdlp-pot-provider), ex.: "http://bgutil:4416".
             * Requer o plugin `bgutil-ytdlp-pot-provider` instalado junto do yt-dlp.
             */
            potProviderUrl: str(env, "YTDLP_POT_PROVIDER_URL"),
            /** Cache do yt-dlp (código do player do YouTube): evita baixá-lo de novo a cada processo. */
            cacheDir: path.resolve(cwd, str(env, "YTDLP_CACHE_DIR", path.join(dataDir, ".ytdlp-cache"))),
            /** Ex.: "web,mweb" ou "default". Vazio usa o padrão do yt-dlp (recomendado nas versões recentes). */
            playerClient: str(env, "YTDLP_PLAYER_CLIENT"),
            /** PO token, formato "CLIENTE.CONTEXTO+TOKEN" (ex.: "mweb.gvs+XXX"). */
            poToken: str(env, "YTDLP_PO_TOKEN"),
            /** Argumentos extras repassados a toda chamada do yt-dlp. */
            extraArgs: splitArgs(str(env, "YTDLP_EXTRA_ARGS")),
            /** Busca detalhada (artista/faixa/álbum) das faixas selecionadas: YouTube Music primeiro, yt-dlp só se faltar. */
            topicLookup: bool(env, "YTDLP_TOPIC_LOOKUP", true),
            /** Faixa indisponível: usa o vídeo equivalente que o YouTube Music tocaria no lugar. */
            musicFallback: bool(env, "YTMUSIC_FALLBACK", true),
            topicLookupConcurrency: int(env, "YTDLP_TOPIC_LOOKUP_CONCURRENCY", 4, { min: 1, max: 16 }),
            topicLookupTimeoutMs: int(env, "YTDLP_TOPIC_LOOKUP_TIMEOUT_MS", 15000, { min: 1000 }),
            /** Faixas por processo do yt-dlp na busca de metadados (evita ~1,5 s de inicialização por faixa). */
            metadataBatchSize: int(env, "YTDLP_METADATA_BATCH_SIZE", 15, { min: 1, max: 50 }),
            /** Cache de metadados por vídeo, em memória. */
            metadataCacheSize: int(env, "METADATA_CACHE_SIZE", 5000, { min: 0 }),
            metadataCacheTtlHours: int(env, "METADATA_CACHE_TTL_HOURS", 24, { min: 1 }),
            /** Salva o cache de metadados em DATA_DIR/metadata-cache.json (sobrevive a reinícios). Desligado nos testes. */
            metadataCachePersist: bool(env, "METADATA_CACHE_PERSIST", nodeEnv !== "test"),
            playlistTimeoutMs: int(env, "YTDLP_PLAYLIST_TIMEOUT_MS", 120_000, { min: 5000 }),
            downloadTimeoutMs: int(env, "YTDLP_DOWNLOAD_TIMEOUT_MS", 600_000, { min: 10_000 }),
            /** Novas tentativas por faixa em falhas passageiras (403, timeout, arquivo bloqueado). */
            downloadRetries: int(env, "YTDLP_DOWNLOAD_RETRIES", 2, { min: 0, max: 10 }),
            /** Teto global de processos do yt-dlp (downloads + metadados). 0 = automático. */
            maxProcesses: int(env, "YTDLP_MAX_PROCESSES", 0, { min: 0, max: 64 }),
            /** Faixas baixadas ao mesmo tempo em cada job. */
            downloadConcurrency: int(env, "YTDLP_DOWNLOAD_CONCURRENCY", 3, { min: 1, max: 8 }),
            /** Pausa entre downloads de um job, para reduzir chance de bloqueio. */
            sleepBetweenDownloadsMs: int(env, "YTDLP_SLEEP_BETWEEN_MS", 0, { min: 0 }),
        },
        /**
         * Proxies do yt-dlp (idealmente residenciais/ISP) — IPs de datacenter costumam ser bloqueados pelo YouTube.
         * Viram um pool com disjuntor por proxy; veja src/helper/proxyPool.ts e docs/DEPLOY.md.
         */
        proxy: {
            /** URLs fixas (YTDLP_PROXY, YTDLP_PROXIES, YTDLP_PROXIES_FILE). */
            urls: proxyList(env, cwd),
            /** URL com "{session}", trocado por um ID aleatório: cada ID = um IP fixo (sessão "sticky"). */
            sessionTemplate: str(env, "YTDLP_PROXY_SESSION_TEMPLATE"),
            /** Falhas seguidas (bloqueio, 429, erro de proxy) até tirar o proxy de uso. */
            failsToOpen: int(env, "PROXY_FAILS_TO_OPEN", 3, { min: 1, max: 100 }),
            /** Pausa inicial (min) de um proxy com problema; dobra a cada nova falha, até 60 min. */
            cooldownMinMinutes: int(env, "PROXY_COOLDOWN_MIN", 5, { min: 1, max: 60 }),
            cooldownMaxMinutes: 60,
            /** Trocas de proxy por faixa (não contam como novas tentativas). */
            maxSwaps: int(env, "PROXY_MAX_SWAPS", 3, { min: 0, max: 20 }),
            /** Checagem periódica de conectividade (padrão: ligada quando há proxy). */
            healthcheck: false,
        },
        cookies: {
            /** Caminho para um cookies.txt (formato Netscape). */
            file: str(env, "COOKIES_PATH"),
            /** Conteúdo do cookies.txt direto na env (multilinha) — útil em PaaS. */
            text: str(env, "COOKIES_TXT"),
            /** Mesmo conteúdo em base64 — mais seguro para painéis que não aceitam quebra de linha. */
            base64: str(env, "COOKIES_BASE64"),
        },
    };

    const { proxy } = config;
    if (proxy.sessionTemplate) {
        if (!proxy.sessionTemplate.includes("{session}")) {
            throw new ConfigError('YTDLP_PROXY_SESSION_TEMPLATE deve conter "{session}" (ex.: http://user-session-{session}:senha@host:porta)');
        }
        validateProxyUrl("YTDLP_PROXY_SESSION_TEMPLATE", proxy.sessionTemplate.split("{session}").join("abc123"));
    }
    const hasPool = proxy.urls.length > 0 || !!proxy.sessionTemplate;
    proxy.healthcheck = bool(env, "YTDLP_PROXY_HEALTHCHECK", hasPool) && hasPool;
    // A consulta ao YouTube Music (undici ProxyAgent) só é feita por proxy HTTP(S) aqui; com SOCKS ela
    // sairia direto pelo IP do servidor — melhor recusar do que vazar o IP e ser bloqueado.
    const socks = [...proxy.urls, proxy.sessionTemplate ?? ""].some((u) => /^socks/i.test(u));
    if (socks && config.ytdlp.musicFallback) {
        throw new ConfigError("Proxy SOCKS não é suportado na consulta ao YouTube Music: use proxy HTTP(S) ou defina YTMUSIC_FALLBACK=false.");
    }
    if (config.ytdlp.potProviderUrl && !/^https?:\/\/[^\s]+$/i.test(config.ytdlp.potProviderUrl)) {
        throw new ConfigError("YTDLP_POT_PROVIDER_URL deve ser uma URL http(s), ex.: http://bgutil:4416");
    }

    if (config.cookies.file && !fs.existsSync(path.resolve(cwd, config.cookies.file))) {
        throw new ConfigError(`COOKIES_PATH aponta para um arquivo inexistente: ${config.cookies.file}`);
    }
    if (config.ytdlp.poToken && !/^[\w-]+\.[\w-]+\+.+$/.test(config.ytdlp.poToken)) {
        throw new ConfigError('YTDLP_PO_TOKEN deve ter o formato "CLIENTE.CONTEXTO+TOKEN" (ex.: "mweb.gvs+XXX")');
    }

    return config;
}

/**
 * Resolve o arquivo de cookies a ser passado ao yt-dlp.
 * Cookies vindos de env são gravados numa cópia gravável (o yt-dlp reescreve o arquivo ao terminar):
 * em produção no tmpfs do container (/tmp, some ao reiniciar e não fica no disco da VM); em dev em DATA_DIR.
 * Por compatibilidade, ainda detecta ./cookies.txt e /app/cookies.txt.
 */
export function resolveCookiesFile(cfg: AppConfig, cwd = process.cwd(), tmpDir = os.tmpdir()): string | null {
    const { file, text, base64 } = cfg.cookies;
    let content: string | undefined;

    if (base64) content = Buffer.from(base64, "base64").toString("utf8");
    else if (text) content = text.replace(/\\n/g, "\n");
    else if (file) content = fs.readFileSync(path.resolve(cwd, file), "utf8");
    else {
        const legacy = [path.resolve(cwd, "cookies.txt"), "/app/cookies.txt"].find((p) => fs.existsSync(p));
        if (!legacy) return null;
        content = fs.readFileSync(legacy, "utf8");
    }

    if (!content.trim()) return null;
    if (!/^# (Netscape )?HTTP Cookie File/m.test(content) && !content.includes("\t")) {
        throw new ConfigError("Cookies inválidos: esperado arquivo no formato Netscape (cookies.txt).");
    }

    const dir = cfg.isProd ? path.join(tmpDir, "mp3-downloader-secrets") : cfg.storage.dataDir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, "cookies.txt");
    fs.writeFileSync(target, content.endsWith("\n") ? content : content + "\n", { mode: 0o600 });
    return target;
}

// ---------- Instância carregada ----------
function load(): AppConfig {
    // .env.local sobrescreve .env; variáveis reais do ambiente têm prioridade sobre ambos.
    for (const file of [".env.local", ".env"]) {
        const p = path.resolve(process.cwd(), file);
        if (fs.existsSync(p)) dotenv.config({ path: p });
    }
    try {
        return buildConfig();
    } catch (err) {
        if (err instanceof ConfigError) {
            console.error(`[config] ${err.message}`);
            process.exit(1);
        }
        throw err;
    }
}

export const config: AppConfig = load();
