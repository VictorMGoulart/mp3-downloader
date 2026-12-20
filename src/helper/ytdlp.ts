import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, resolveCookiesFile, type AppConfig } from "../config";
import { type Lease, type ProxyOutcome, maskSecrets, proxyPool } from "./proxyPool";

/**
 * Camada única de acesso ao binário do yt-dlp:
 * - monta os argumentos comuns (cookies, proxy, PO token, ffmpeg, extras da env);
 * - credenciais (proxy, PO token) vão num arquivo de config 0600, nunca na linha de comando
 *   (que aparece no `ps` e em /proc para qualquer processo da máquina);
 * - SEMPRE separa a URL com "--" para que nada vindo do usuário seja interpretado como opção;
 * - aplica timeout e limita quantos processos rodam ao mesmo tempo.
 */

let cookiesFile: string | null | undefined;
export function getCookiesFile(): string | null {
    if (cookiesFile === undefined) cookiesFile = resolveCookiesFile(config);
    return cookiesFile;
}

// ---------- Arquivos de config com segredos ----------

/** Aspas para o shlex (POSIX) que o yt-dlp usa ao ler arquivos de config. */
export function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

let secretDir: string | undefined;
/** Pasta privada (0700) em os.tmpdir() para os arquivos de config com credenciais. */
function getSecretDir(): string {
    if (!secretDir || !fs.existsSync(secretDir)) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdlp-secrets-"));
        fs.chmodSync(dir, 0o700);
        process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
        secretDir = dir;
    }
    return secretDir;
}

const secretFiles = new Map<string, string>();
const MAX_SECRET_FILES = 64;

/**
 * Grava (uma vez por conteúdo) um arquivo de config do yt-dlp, modo 0600, e devolve o caminho.
 * Se o arquivo sumir, é recriado: o yt-dlp ignora em silêncio um --config-locations inexistente,
 * o que faria a requisição sair SEM proxy.
 */
export function writeSecretConfig(lines: string[]): string {
    const content = lines.join("\n") + "\n";
    const key = crypto.createHash("sha256").update(content).digest("hex").slice(0, 24);
    let file = secretFiles.get(key);
    if (file) secretFiles.delete(key); // reinsere no fim (LRU)
    if (!file || !fs.existsSync(file)) {
        file = path.join(getSecretDir(), `${key}.conf`);
        fs.writeFileSync(file, content, { mode: 0o600 });
    }
    secretFiles.set(key, file);
    // Sessões sticky geram uma URL por sessão: mantém só os mais recentes.
    // (O yt-dlp lê o arquivo só ao iniciar, então apagar um antigo não afeta processos em andamento.)
    while (secretFiles.size > MAX_SECRET_FILES) {
        const [oldKey, oldFile] = secretFiles.entries().next().value as [string, string];
        secretFiles.delete(oldKey);
        fs.rmSync(oldFile, { force: true });
    }
    return file;
}

export type BuildOptions = {
    /** Proxy emprestado do pool para esta execução (null/omitido = sai direto). */
    lease?: Lease | null;
    /** Força outro player_client nesta execução (ex.: "android_vr" após erro de PO token). */
    playerClient?: string;
    /** Gravação do arquivo de segredos (injetável nos testes). */
    writeConfig?: (lines: string[]) => string;
};

export function buildCommonArgs(cfg: AppConfig["ytdlp"], cookies: string | null, opts: BuildOptions = {}): string[] {
    // --ignore-config: não lê configs do usuário/sistema (comportamento previsível), mas ainda carrega
    // os arquivos passados em --config-locations (veja a ajuda de --ignore-config no yt-dlp).
    const args = ["--no-warnings", "--ignore-config", "--cache-dir", cfg.cacheDir];
    const secret: string[] = [];

    if (cookies) args.push("--cookies", cookies);
    if (opts.lease) secret.push(`--proxy ${shellQuote(opts.lease.url)}`);
    if (cfg.ffmpegLocation) args.push("--ffmpeg-location", cfg.ffmpegLocation);

    const youtubeArgs: string[] = [];
    const playerClient = opts.playerClient ?? cfg.playerClient;
    if (playerClient) youtubeArgs.push(`player_client=${playerClient}`);
    if (cfg.poToken) youtubeArgs.push(`po_token=${cfg.poToken}`);
    if (youtubeArgs.length) {
        const value = `youtube:${youtubeArgs.join(";")}`;
        // Um segundo --extractor-args "youtube:..." substituiria o primeiro por inteiro, então com
        // PO token manual o bloco todo vai para o arquivo de segredos.
        if (cfg.poToken) secret.push(`--extractor-args ${shellQuote(value)}`);
        else args.push("--extractor-args", value);
    }
    if (cfg.potProviderUrl) args.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${cfg.potProviderUrl}`);
    if (secret.length) args.push("--config-locations", (opts.writeConfig ?? writeSecretConfig)(secret));

    args.push(...cfg.extraArgs);
    return args;
}

/** Monta a linha final: comuns + específicos + "--" + URL(s). */
export function buildArgs(
    specific: string[],
    urls: string | string[],
    cfg = config.ytdlp,
    cookies = getCookiesFile(),
    opts: BuildOptions = {}
): string[] {
    return [...buildCommonArgs(cfg, cookies, opts), ...specific, "--", ...(Array.isArray(urls) ? urls : [urls])];
}

// ---------- Semáforo simples ----------
class Semaphore {
    private queue: (() => void)[] = [];
    private active = 0;
    constructor(private readonly max: number) {}

    async acquire(): Promise<() => void> {
        if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
        this.active++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.active--;
            this.queue.shift()?.();
        };
    }
}

// Downloads + listagens + buscas compartilham o mesmo limite de processos.
const processLimit = new Semaphore(
    Math.max(config.limits.maxConcurrentJobs * config.ytdlp.downloadConcurrency, config.ytdlp.topicLookupConcurrency) + 1
);

export type RunOptions = {
    timeoutMs: number;
    onStdoutLine?: (line: string) => void;
    onStderrLine?: (line: string) => void;
    /** Cancela (mata o processo) quando abortado — ex.: cliente fechou a conexão. */
    signal?: AbortSignal;
    /** Proxy usado (o mesmo passado ao buildArgs): o resultado é informado ao pool. */
    lease?: Lease | null;
};

export type RunResult = {
    code: number | null;
    stderr: string;
    timedOut: boolean;
    aborted?: boolean;
    /** Classificação do erro (só quando code != 0 ou tempo esgotado). */
    failure?: YtDlpFailure;
};

/** Executa o yt-dlp, entregando stdout linha a linha. Nunca usa shell. */
export async function runYtDlp(args: string[], opts: RunOptions): Promise<RunResult> {
    if (opts.signal?.aborted) return { code: null, stderr: "", timedOut: false, aborted: true };
    const release = await processLimit.acquire();
    let started = 0;
    try {
        if (opts.signal?.aborted) return { code: null, stderr: "", timedOut: false, aborted: true };
        const result = await new Promise<RunResult>((resolve, reject) => {
            let proc: ChildProcess;
            try {
                proc = spawn(config.ytdlp.bin, args, { shell: false, windowsHide: true });
                started = Date.now();
            } catch (err) {
                return reject(err);
            }

            let stderr = "";
            let timedOut = false;
            let aborted = false;
            const timer = setTimeout(() => {
                timedOut = true;
                proc.kill("SIGKILL");
            }, opts.timeoutMs);
            const onAbort = () => {
                aborted = true;
                proc.kill("SIGKILL");
            };
            opts.signal?.addEventListener("abort", onAbort, { once: true });

            const lineReader = (cb?: (line: string) => void) => {
                let buf = "";
                return {
                    push(chunk: Buffer) {
                        buf += chunk.toString();
                        // yt-dlp usa \r para atualizar progresso na mesma linha
                        const parts = buf.split(/\r?\n|\r/);
                        buf = parts.pop() ?? "";
                        if (cb) for (const p of parts) if (p.trim()) cb(p);
                    },
                    flush() {
                        if (cb && buf.trim()) cb(buf);
                        buf = "";
                    },
                };
            };

            const out = lineReader(opts.onStdoutLine);
            const err = lineReader((raw) => {
                const line = maskSecrets(raw);
                stderr = (stderr + line + "\n").slice(-4000);
                opts.onStderrLine?.(line);
            });

            proc.stdout?.on("data", (c: Buffer) => out.push(c));
            proc.stderr?.on("data", (c: Buffer) => err.push(c));
            proc.on("error", (e: NodeJS.ErrnoException) => {
                clearTimeout(timer);
                opts.signal?.removeEventListener("abort", onAbort);
                reject(
                    e.code === "ENOENT"
                        ? new Error(`yt-dlp não encontrado ("${config.ytdlp.bin}"). Instale-o ou defina YTDLP_PATH.`)
                        : e
                );
            });
            proc.on("close", (code) => {
                clearTimeout(timer);
                opts.signal?.removeEventListener("abort", onAbort);
                out.flush();
                err.flush();
                resolve({ code, stderr, timedOut, aborted });
            });
        });
        if (!result.aborted && (result.code !== 0 || result.timedOut)) {
            result.failure = result.timedOut ? TIMEOUT_FAILURE : classifyYtDlpError(result.stderr);
        }
        if (opts.lease && !result.aborted) {
            proxyPool().report(opts.lease, result.failure ? outcomeOf(result.failure.kind) : "ok", Date.now() - started);
        }
        return result;
    } finally {
        release();
    }
}

// ---------- Classificação de erros ----------

export type YtDlpErrorKind =
    | "proxy"
    | "bot"
    | "ratelimited"
    | "age"
    | "unavailable"
    | "pot"
    | "extractor"
    | "forbidden"
    | "network"
    | "unknown";

export type YtDlpFailure = {
    kind: YtDlpErrorKind;
    /** Vale tentar de novo (mesmo proxy ou outro). */
    retryable: boolean;
    /** A próxima tentativa deve sair por outro IP. */
    swapProxy: boolean;
    /** Mensagem em português para o usuário/log. */
    hint: string;
};

const TIMEOUT_FAILURE: YtDlpFailure = {
    kind: "network",
    retryable: true,
    swapProxy: false,
    hint: "Tempo esgotado falando com o YouTube.",
};

/** Ordem importa: o primeiro padrão que casar define o tipo. */
const ERROR_PATTERNS: { kind: YtDlpErrorKind; re: RegExp; retryable: boolean; swapProxy: boolean; hint: string }[] = [
    {
        kind: "proxy",
        // Com proxy, "Connection refused" quase sempre é o proxy fora do ar (o YouTube não recusa conexões).
        re: /Unable to connect to proxy|ProxyError|Connection refused|Tunnel connection failed|Cannot connect to proxy|Proxy Authentication Required|HTTP Error 407|\b407 Proxy/i,
        retryable: true,
        swapProxy: true,
        hint: "Falha ao conectar no proxy (fora do ar ou credenciais erradas).",
    },
    {
        kind: "bot",
        re: /Sign in to confirm you.re not a bot|LOGIN_REQUIRED(?![^\n]*\bage\b)/i,
        retryable: true,
        swapProxy: true,
        hint: "O YouTube bloqueou a requisição do servidor (verificação anti-bot). Configure cookies, proxy ou PO token.",
    },
    {
        kind: "ratelimited",
        re: /HTTP Error 429|Too Many Requests|content isn.t available, try again later/i,
        retryable: true,
        swapProxy: true,
        hint: "O YouTube está limitando requisições deste servidor (429). Tente novamente mais tarde.",
    },
    {
        kind: "age",
        re: /confirm your age|inappropriate for some users|age[- ]restricted/i,
        retryable: false,
        swapProxy: false,
        hint: "Vídeo com restrição de idade (exige conta logada).",
    },
    {
        kind: "unavailable",
        re: /Private video|Video unavailable|not available in your country|This video (?:is|has been) (?:no longer available|removed|unavailable|private)|The uploader has not made this video available/i,
        retryable: false,
        swapProxy: false,
        hint: "Vídeo privado ou indisponível.",
    },
    {
        kind: "pot",
        re: /PO Token|po_token|bgutil|GVS PO/i,
        retryable: true,
        swapProxy: false,
        hint: "O YouTube exigiu PO token. Verifique o provedor (bgutil) ou YTDLP_PO_TOKEN.",
    },
    {
        kind: "extractor",
        re: /n challenge|nsig|Signature extraction failed|No supported JavaScript runtime|Requested format is not available|Unable to extract|Failed to extract any player response/i,
        retryable: true,
        swapProxy: false,
        hint: "O yt-dlp não conseguiu ler o player do YouTube — atualize o yt-dlp.",
    },
    {
        kind: "forbidden",
        re: /HTTP Error 403|unable to download video data|did not get any data blocks/i,
        retryable: true,
        swapProxy: false,
        hint: "O YouTube recusou o download do áudio (403).",
    },
    {
        kind: "network",
        re: /timed out|Connection (?:reset|aborted)|IncompleteRead|HTTP Error 5\d\d|Temporary failure in name resolution|Remote end closed/i,
        retryable: true,
        swapProxy: false,
        hint: "Falha de rede passageira.",
    },
];

/** Classifica a falha do yt-dlp para decidir: repetir, trocar de proxy ou desistir. */
export function classifyYtDlpError(stderr: string): YtDlpFailure {
    for (const p of ERROR_PATTERNS) {
        if (p.re.test(stderr)) return { kind: p.kind, retryable: p.retryable, swapProxy: p.swapProxy, hint: p.hint };
    }
    return { kind: "unknown", retryable: false, swapProxy: false, hint: "" };
}

/** Resultado para o pool de proxies (o que conta contra o proxy e o que é problema do vídeo). */
export function outcomeOf(kind: YtDlpErrorKind): ProxyOutcome {
    switch (kind) {
        case "age":
        case "unknown":
            return "fatal";
        default:
            return kind;
    }
}

/** Traduz erros conhecidos do yt-dlp em mensagens úteis para o usuário. */
export function explainYtDlpError(stderr: string): string | null {
    if (/The playlist does not exist|This playlist .* (private|unavailable)/i.test(stderr)) {
        return "Playlist inexistente ou privada.";
    }
    const { kind, hint } = classifyYtDlpError(stderr);
    // Só os tipos que fazem sentido mostrar ao usuário; o resto cai na mensagem genérica.
    return ["proxy", "bot", "ratelimited", "age", "unavailable", "pot", "extractor"].includes(kind) ? hint : null;
}

let cachedVersion: Promise<string | null> | null = null;
export function getYtDlpVersion(): Promise<string | null> {
    cachedVersion ??= new Promise((resolve) => {
        try {
            const p = spawn(config.ytdlp.bin, ["--version"], { shell: false, windowsHide: true });
            let out = "";
            p.stdout.on("data", (d) => (out += d));
            p.on("error", () => resolve(null));
            p.on("close", (code) => resolve(code === 0 ? out.trim() : null));
        } catch {
            resolve(null);
        }
    });
    return cachedVersion;
}
