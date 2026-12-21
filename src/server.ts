import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { config } from "./config";
import { DownloadError, downloadMP3, durationLimitMessage, findReplacement, listPlaylist, lookupMetadata, removePartialFiles } from "./helper/youtube.adapter";
import { flushMetadataCache } from "./helper/youtube.adapter";
import { zipFolder } from "./helper/zipper";
import { JobQueue, TrackTimeEstimator, estimateRetryAfter } from "./helper/jobQueue";
import { ProgressTracker } from "./helper/jobProgress";
import { fileSize, logStage } from "./helper/log";
import { metrics } from "./helper/metrics";
import { removeQuietly } from "./helper/fsRetry";
import { clientIp, createConnectionCounter, createDailyQuota, createRateLimiter, ipBucket } from "./helper/rateLimit";
import { PublicError, maskUrlCredentials, securityHeaders, verifyTurnstile } from "./helper/security";
import { DownloadItem, ValidationError, parseDownloadRequest, parseMetadataRequest, parseYoutubeUrl, safeFilename } from "./helper/validation";
import { type YtDlpErrorKind, getCookiesFile, getYtDlpVersion } from "./helper/ytdlp";
import { proxyPool } from "./helper/proxyPool";
import { nextRetryStep } from "./helper/retryPolicy";
import { DownloadProgressEvent } from "./type/video.type";

const app = express();

app.disable("x-powered-by");
if (config.server.trustProxy) app.set("trust proxy", 1);
if (config.server.corsOrigins.length) app.use(cors({ origin: config.server.corsOrigins }));
// Sem limite de faixas por download: uma lista de alguns milhares de faixas ocupa poucos MB.
app.use(express.json({ limit: "10mb" }));
app.use(securityHeaders({ hsts: config.isProd }));
// Arquivos de /assets têm hash no nome (Vite): podem ficar em cache para sempre.
// index.html sempre revalida, para pegar o build novo logo após um deploy.
app.use(
    express.static(config.server.publicDir, {
        index: "index.html",
        maxAge: config.isProd ? "1h" : 0,
        setHeaders: (res, filePath) => {
            const rel = path.relative(config.server.publicDir, filePath).split(path.sep).join("/");
            if (rel.startsWith("assets/")) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            else if (rel === "index.html") res.setHeader("Cache-Control", "no-cache");
        },
    })
);

const limiter = createRateLimiter(
    config.limits.rateLimitPerWindow,
    config.limits.rateLimitWindowMinutes * 60_000,
    Date.now,
    (req) => ipBucket(clientIp(req, config.server.clientIpHeader))
);
/** A busca detalhada é feita em vários pedidos pequenos (até 25 faixas): tem um limite próprio, mais folgado. */
const metadataLimiter = createRateLimiter(
    config.limits.rateLimitPerWindow * 10,
    config.limits.rateLimitWindowMinutes * 60_000,
    Date.now,
    (req) => ipBucket(clientIp(req, config.server.clientIpHeader))
);
/** Chave por visitante (IPv6 agrupado por /64) para cota e conexões. */
const visitorKey = (req: Request) => ipBucket(clientIp(req, config.server.clientIpHeader));
const dailyQuota = createDailyQuota(config.limits.dailyTrackQuotaPerIp);
const sseConnections = createConnectionCounter(config.limits.maxSseClientsPerIp);

/** Espaço livre (MB) no disco de DATA_DIR; Infinity se não der para medir. */
function freeDiskMb(): number {
    try {
        const s = fs.statfsSync(config.storage.dataDir);
        return (s.bavail * s.bsize) / 1024 / 1024;
    } catch {
        return Infinity;
    }
}
/** O disco pode ser compartilhado com outros apps: abaixo do mínimo, não começa nem continua downloads. */
const diskLow = () => config.limits.minFreeDiskMb > 0 && freeDiskMb() < config.limits.minFreeDiskMb;

// ---------- Jobs ----------
interface JobData {
    id: string;
    status: DownloadProgressEvent["status"];
    items: DownloadItem[];
    zipName: string;
    zipPath: string;
    tempFolder: string;
    currentIndex: number;
    totalCount: number;
    currentItem?: DownloadItem;
    percent: number;
    message: string;
    clients: Response[];
    createdAt: number;
    /** Último uso (criação, conclusão, download do ZIP) — base da expiração. */
    lastAccess: number;
    /** Cancela o processamento quando o job é descartado. */
    abort: AbortController;
    mp3Count?: number;
    /** Progresso (0–100) de cada faixa, pelo índice (soma incremental). */
    progress: ProgressTracker;
    completedCount: number;
    failedIds: string[];
    /** Quantos failedIds já foram enviados a todos os clientes (evita reenviar a lista a cada evento). */
    failedSent: number;
    /** Quando saiu da fila e começou a baixar. */
    startedAt?: number;
    /** Última vez que havia alguém acompanhando o progresso (SSE). Sem ninguém por muito tempo, o job é cancelado. */
    lastClientAt: number;
}

const jobs = new Map<string, JobData>();
const isRunning = (j: JobData) => j.status === "pending" || j.status === "downloading" || j.status === "zipping";
const activeJobs = () => [...jobs.values()].filter(isRunning).length;

/**
 * Envia o estado do job pelo SSE. Com `only`, manda o estado completo só para esse cliente
 * (recém-conectado) em vez de repetir para todos.
 */
function broadcastJob(job: JobData, only?: Response) {
    const final = job.status === "completed" || job.status === "error";
    const withFailed = only !== undefined || final || job.failedIds.length !== job.failedSent;
    const payload: DownloadProgressEvent = {
        jobId: job.id,
        status: job.status,
        queuePosition: job.status === "queued" ? downloadQueue.position(job) : undefined,
        currentIndex: job.currentIndex,
        totalCount: job.totalCount,
        currentVideo: job.currentItem
            ? { id: job.currentItem.id, title: job.currentItem.title, author: job.currentItem.author }
            : undefined,
        percent: job.percent,
        overallPercent: job.progress.overall,
        completedCount: job.completedCount,
        failedIds: withFailed ? job.failedIds : undefined,
        message: job.message,
        downloadUrl: job.status === "completed" ? `/api/download/${job.id}/zip` : undefined,
    };
    if (!only && withFailed) job.failedSent = job.failedIds.length;
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of only ? [only] : job.clients) {
        try {
            client.write(data);
        } catch {
            // cliente desconectado
        }
    }
}

// ---------- Fila de downloads ----------
const trackTimes = new TrackTimeEstimator();
const queueMessage = (position: number) => `Na fila (posição ${position}). Aguardando outros downloads terminarem...`;

const downloadQueue = new JobQueue<JobData>(
    config.limits.maxConcurrentJobs,
    config.limits.maxQueuedJobs,
    startJob,
    () => {
        // A fila andou: avisa cada job que continua esperando da nova posição.
        for (const job of downloadQueue.queuedJobs) {
            job.message = queueMessage(downloadQueue.position(job));
            broadcastJob(job);
        }
    }
);

function startJob(job: JobData): Promise<void> {
    job.status = "pending";
    job.startedAt = Date.now();
    job.message = "Iniciando fila de downloads...";
    return processDownloadQueue(job).then(
        () => {
            if (job.status === "completed") trackTimes.record(Date.now() - job.startedAt!, job.totalCount);
        },
        (err) => {
            console.error("[job]", err);
            job.status = "error";
            job.message = "Erro inesperado no processamento.";
            job.lastAccess = Date.now();
            broadcastJob(job);
        }
    );
}

function removeJobFiles(job: JobData) {
    removeQuietly(job.tempFolder);
    removeQuietly(job.zipPath);
}

/**
 * Descarta o job. Se ainda estiver baixando, só cancela: a fila apaga os arquivos quando o
 * yt-dlp terminar de fato (no Windows ele segura o .part até o processo morrer).
 */
function removeJob(job: JobData) {
    const running = isRunning(job);
    job.abort.abort();
    if (job.status === "queued") downloadQueue.remove(job); // nunca começou: só sai da fila
    if (!running) removeJobFiles(job);
    for (const c of job.clients) c.end();
    jobs.delete(job.id);
}

/** Pasta/ZIP de job: "<uuid>" ou "<uuid>.zip". Só esses nomes são apagados pela varredura. */
const JOB_ENTRY = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(.zip)?$/i;

/**
 * Apaga sobras de jobs que não existem mais (servidor reiniciado, cancelamentos).
 * Os jobs vivem só em memória, então no boot tudo que estiver em DATA_DIR é órfão.
 */
function sweepOrphans(minAgeMs: number) {
    let entries: string[];
    try {
        entries = fs.readdirSync(config.storage.dataDir);
    } catch {
        return;
    }
    for (const name of entries) {
        const m = name.match(JOB_ENTRY);
        if (!m || jobs.has(m[1].toLowerCase())) continue;
        const full = path.join(config.storage.dataDir, name);
        try {
            if (Date.now() - fs.statSync(full).mtimeMs < minAgeMs) continue;
            fs.rmSync(full, { recursive: true, force: true });
        } catch {
            // em uso ou já removido
        }
    }
}

setInterval(() => {
    const ttl = config.storage.jobTtlMinutes * 60_000;
    // Só expira o que já terminou: um download longo (playlist grande) não pode ser cortado no meio.
    // Jobs na fila também não expiram: ainda vão rodar.
    for (const job of jobs.values()) {
        if (!isRunning(job) && job.status !== "queued" && Date.now() - job.lastAccess > ttl) removeJob(job);
    }
    // Aba fechada no meio do download: ninguém vai buscar o ZIP, então não vale gastar proxy/CPU/disco.
    const abandonMs = config.limits.abandonedJobMinutes * 60_000;
    for (const job of jobs.values()) {
        if (abandonMs > 0 && isRunning(job) && job.clients.length === 0 && Date.now() - job.lastClientAt > abandonMs) {
            console.warn(`[job] ${job.id}: sem ninguém acompanhando há ${config.limits.abandonedJobMinutes} min, cancelando`);
            removeJob(job);
        }
    }
    sweepOrphans(5 * 60_000);
}, 60_000).unref();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function processDownloadQueue(job: JobData) {
    try {
        await runQueue(job);
    } finally {
        // Cancelado (descartado, outra playlist, servidor encerrando): o yt-dlp já saiu, então dá para apagar tudo.
        if (job.abort.signal.aborted) removeJobFiles(job);
    }
}

/** Nome de arquivo único dentro do job (duas faixas com o mesmo "Artista - Título" não se sobrescrevem). */
function uniqueFilename(base: string, used: Set<string>): string {
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})`;
    used.add(name.toLowerCase());
    return name;
}

/**
 * Baixa uma faixa, repetindo em falhas passageiras. Retorna false se ela teve de ser pulada.
 * Cada tentativa usa um proxy do pool do começo ao fim; bloqueio/429/proxy fora do ar trocam de
 * proxy entre tentativas (contam em PROXY_MAX_SWAPS, não como tentativa). Veja retryPolicy.ts.
 */
async function downloadWithRetries(
    job: JobData,
    item: DownloadItem,
    filename: string,
    onProgress: (percent: number) => void
): Promise<boolean> {
    const maxAttempts = 1 + config.ytdlp.downloadRetries;
    const pool = proxyPool();
    let lease = pool.acquire("download");
    let playerClient: string | undefined;
    let swaps = 0;
    let forbiddenRetried = false;
    const clientRetried = new Set<YtDlpErrorKind>();
    let url = item.url;
    const tried = [item.id];
    let lookups = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await downloadMP3(url, filename, job.tempFolder, item.author, item.title, item.album, {
                onProgress,
                signal: job.abort.signal,
                attempt,
                lease,
                playerClient,
            });
            return true;
        } catch (err) {
            if (job.abort.signal.aborted) return false;
            const message = (err as Error).message;
            removePartialFiles(job.tempFolder, filename);

            // Indisponível: tenta o vídeo equivalente que o YouTube Music toca no lugar (as tags editadas continuam).
            // Até 2 buscas: o substituto do YouTube Music e, se ele também estiver bloqueado, a mesma faixa por busca.
            if (err instanceof DownloadError && err.unavailable && lookups < 2) {
                lookups++;
                job.message = `"${item.title}" está indisponível. Procurando versão equivalente...`;
                broadcastJob(job);
                const found = await findReplacement(item.id, item, job.abort.signal, tried);
                if (job.abort.signal.aborted) return false;
                if (found) {
                    console.warn(`[download] ${item.id}: indisponível, usando ${found.id} (${found.author} - ${found.title})`);
                    tried.push(found.id);
                    url = `https://www.youtube.com/watch?v=${found.id}`;
                    job.message = `Baixando versão equivalente de "${item.title}"`;
                    broadcastJob(job);
                    attempt--; // a troca não conta como tentativa
                    continue;
                }
            }

            const failure =
                err instanceof DownloadError ? { kind: err.kind, retryable: err.retryable } : { kind: "unknown" as const, retryable: false };
            const step = nextRetryStep(failure, {
                attempt,
                maxAttempts,
                swaps,
                maxSwaps: config.proxy.maxSwaps,
                canSwap: pool.canSwap(lease),
                forbiddenRetried,
                clientRetried,
            });
            const via = lease ? ` via ${lease.id}` : "";
            if (step.action === "fail") {
                console.error(`[download] ${item.id}: ${message} (${failure.kind}${via})`);
                job.message = `Falha em "${item.title}": ${message}. Pulando...`;
                broadcastJob(job);
                return false;
            }

            onProgress(0);
            if (step.action === "swap") {
                swaps++;
                const previous = lease;
                lease = pool.acquire("download", previous ? [previous.id] : []);
                attempt--; // troca de proxy não conta como tentativa
                console.warn(`[download] ${item.id}: ${failure.kind}${via}; trocando para ${lease?.id} (${swaps}/${config.proxy.maxSwaps})`);
                job.message = `"${item.title}": bloqueio no servidor, tentando por outra conexão...`;
            } else if (step.action === "client") {
                clientRetried.add(failure.kind);
                playerClient = step.playerClient;
                attempt--;
                if (failure.kind === "extractor") console.warn(`[download] ${item.id}: falha do extrator (${message}) — atualize o yt-dlp`);
                else console.warn(`[download] ${item.id}: ${failure.kind}; tentando com player_client=${step.playerClient}`);
                job.message = `Falha temporária em "${item.title}". Tentando de outro jeito...`;
            } else {
                if (failure.kind === "forbidden") forbiddenRetried = true;
                console.warn(`[download] ${item.id}: tentativa ${attempt} falhou (${message}${via}). Tentando de novo...`);
                job.message = `Falha temporária em "${item.title}". Tentando de novo (${attempt + 1}/${maxAttempts})...`;
            }
            broadcastJob(job);
            if (step.delayMs) await sleep(step.delayMs);
            if (job.abort.signal.aborted) return false;
        }
    }
    return false;
}

async function runQueue(job: JobData) {
    job.status = "downloading";
    const usedNames = new Set<string>();
    const failures: string[] = [];
    let next = 0;
    let lastBroadcast = 0;
    const throttledBroadcast = () => {
        // evita inundar o SSE com dezenas de eventos por segundo
        if (Date.now() - lastBroadcast > 250) {
            lastBroadcast = Date.now();
            broadcastJob(job);
        }
    };

    let stoppedForDisk = false;
    const worker = async () => {
        while (!job.abort.signal.aborted && next < job.items.length) {
            if (diskLow()) {
                // Para de baixar e entrega o que já foi baixado; as faixas restantes contam como falha.
                stoppedForDisk = true;
                while (next < job.items.length) {
                    const skipped = job.items[next++];
                    failures.push(skipped.title);
                    job.failedIds.push(skipped.id);
                    metrics.track("download", false);
                    job.completedCount++;
                }
                job.currentIndex = job.completedCount;
                job.message = "Servidor com pouco espaço em disco: entregando as faixas já baixadas.";
                broadcastJob(job);
                return;
            }
            const i = next++;
            const item = job.items[i];
            // currentIndex = faixas concluídas; currentItem = a última que começou
            job.currentItem = item;
            job.message = `Baixando: ${item.author} - ${item.title}`;
            broadcastJob(job);

            const filename = uniqueFilename(safeFilename(`${item.author} - ${item.title}`, item.id), usedNames);
            const ok = await downloadWithRetries(job, item, filename, (percent) => {
                job.progress.set(i, percent);
                job.percent = Math.round(percent);
                throttledBroadcast();
            });
            if (job.abort.signal.aborted) return;

            job.progress.set(i, 100);
            job.completedCount++;
            metrics.track("download", ok);
            job.currentIndex = job.completedCount;
            if (!ok) {
                failures.push(item.title);
                job.failedIds.push(item.id);
            }
            broadcastJob(job);

            if (config.ytdlp.sleepBetweenDownloadsMs && next < job.items.length) {
                await sleep(config.ytdlp.sleepBetweenDownloadsMs);
            }
        }
    };

    const workers = Math.min(config.ytdlp.downloadConcurrency, job.items.length);
    await Promise.all(Array.from({ length: workers }, worker));

    if (job.abort.signal.aborted) return;
    job.status = "zipping";
    job.percent = 100;
    job.message = "Compactando arquivos...";
    broadcastJob(job);

    const zipStartedAt = Date.now();
    try {
        const mp3Count = await zipFolder(job.tempFolder, job.zipPath);
        logStage({ stage: "zip", durationMs: Date.now() - zipStartedAt, ok: true, items: mp3Count, bytes: fileSize(job.zipPath) });
        removeQuietly(job.tempFolder);
        if (job.abort.signal.aborted) return;
        job.mp3Count = mp3Count;
        job.lastAccess = Date.now();

        if (mp3Count === 0) {
            job.status = "error";
            job.message = "Nenhuma música pôde ser baixada.";
        } else {
            job.status = "completed";
            job.message = `Concluído · ${mp3Count} de ${job.totalCount} faixa(s)`;
            if (stoppedForDisk) job.message += " · interrompido por falta de espaço no servidor";
            else if (failures.length) job.message += ` · falharam: ${failures.join(", ")}`;
        }
    } catch (err) {
        logStage({ stage: "zip", durationMs: Date.now() - zipStartedAt, ok: false });
        console.error("[zip]", err);
        job.status = "error";
        job.message = "Erro ao gerar o arquivo ZIP.";
        job.lastAccess = Date.now();
    }
    broadcastJob(job);
}

// ---------- Rotas ----------
/** Cancela o trabalho em andamento (yt-dlp, consultas pelo proxy) se o cliente desconectar. */
function abortOnClose(res: Response): AbortSignal {
    const abort = new AbortController();
    res.on("close", () => {
        if (!res.writableFinished) abort.abort();
    });
    return abort.signal;
}

/** Começa uma resposta NDJSON (uma mensagem JSON por linha) e devolve a função que envia cada mensagem. */
function startNdjson(res: Response): (msg: unknown) => void {
    res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
    });
    return (msg) => {
        if (!res.writableEnded) res.write(JSON.stringify(msg) + "\n");
    };
}

/**
 * Lista a playlist (NDJSON), só com o que a listagem rápida traz:
 *   {"type":"list","videos":[...],"pending":0}
 *   {"type":"done"}
 * Faixas com metadataSource "basic" podem ser completadas em /api/metadata.
 */
app.post("/api/playlist", limiter.middleware, async (req: Request, res: Response, next: NextFunction) => {
    const signal = abortOnClose(res);
    let videos;
    try {
        const url = parseYoutubeUrl(req.body?.url);
        videos = await listPlaylist(url, signal);
    } catch (err) {
        return next(err);
    }
    if (signal.aborted) return;
    if (videos.length === 0) {
        return res.status(404).json({
            error: "Nenhuma música encontrada. Verifique se a URL está correta e se a playlist é pública ou não listada.",
        });
    }

    const send = startNdjson(res);
    send({ type: "list", videos, pending: 0 });
    send({ type: "done" });
    res.end();
});

/**
 * Busca detalhada (artista, título e álbum oficiais) só das faixas pedidas — as que o usuário selecionou.
 *   {"type":"track","id":"<id original>","video":{...}} → cada faixa conforme fica pronta
 *   {"type":"done"}
 */
app.post("/api/metadata", metadataLimiter.middleware, async (req: Request, res: Response, next: NextFunction) => {
    const signal = abortOnClose(res);
    let ids: string[];
    try {
        ids = parseMetadataRequest(req.body);
    } catch (err) {
        return next(err);
    }

    const send = startNdjson(res);
    try {
        await lookupMetadata(ids, (id, video) => send({ type: "track", id, video }), signal);
        send({ type: "done" });
    } catch (err) {
        console.error("[metadata]", err);
        send({ type: "error", error: "Falha ao buscar parte dos metadados." });
    }
    res.end();
});

app.post("/api/download", limiter.middleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { items, zipName } = parseDownloadRequest(req.body, config.limits.maxTracksPerJob);

        // Anti-robô opcional (Cloudflare Turnstile): só vale com TURNSTILE_SECRET_KEY definida.
        if (config.turnstile.secretKey) {
            const check = await verifyTurnstile(
                req.body?.turnstileToken,
                config.turnstile.secretKey,
                clientIp(req, config.server.clientIpHeader)
            );
            if (!check.ok && check.reason === "unavailable") {
                res.setHeader("Retry-After", "30");
                return res.status(503).json({ error: "Não foi possível confirmar a verificação anti-robô. Tente novamente." });
            }
            if (!check.ok) return res.status(403).json({ error: "Verificação anti-robô inválida ou expirada. Recarregue a página." });
        }

        // Duração já conhecida pela listagem: recusa cedo. O yt-dlp confere de novo no download (--match-filter).
        const maxDuration = config.limits.maxVideoDurationSeconds;
        const tooLong = maxDuration > 0 ? items.filter((i) => (i.durationSeconds ?? 0) > maxDuration) : [];
        if (tooLong.length) {
            const names = tooLong.slice(0, 5).map((i) => `"${i.title}"`).join(", ") + (tooLong.length > 5 ? "..." : "");
            return res.status(400).json({
                error: `${durationLimitMessage(maxDuration)} Desmarque ${tooLong.length === 1 ? "a faixa" : `as ${tooLong.length} faixas`}: ${names}.`,
            });
        }

        if (diskLow()) {
            res.setHeader("Retry-After", "300");
            return res.status(503).json({ error: "Servidor sem espaço em disco no momento. Tente novamente mais tarde." });
        }
        if (downloadQueue.full) {
            const running = downloadQueue.runningJobs.map((j) => j.totalCount - j.completedCount);
            res.setHeader("Retry-After", String(estimateRetryAfter(running, trackTimes.secondsPerTrack)));
            return res.status(503).json({ error: "Servidor ocupado com outros downloads. Tente novamente em instantes." });
        }

        const quota = dailyQuota.consume(visitorKey(req), items.length);
        if (!quota.allowed) {
            res.setHeader("Retry-After", String(quota.retryAfterSec));
            const left = Math.max(0, quota.remaining);
            return res.status(429).json({
                error: `Limite diário de ${config.limits.dailyTrackQuotaPerIp} faixas atingido${left ? ` (restam ${left} hoje)` : ""}. Tente novamente amanhã.`,
            });
        }

        const id = crypto.randomUUID();
        const job: JobData = {
            id,
            status: "queued",
            items,
            zipName,
            zipPath: path.join(config.storage.dataDir, `${id}.zip`),
            tempFolder: path.join(config.storage.dataDir, id),
            currentIndex: 0,
            totalCount: items.length,
            percent: 0,
            message: "",
            clients: [],
            createdAt: Date.now(),
            lastAccess: Date.now(),
            abort: new AbortController(),
            progress: new ProgressTracker(items.length),
            completedCount: 0,
            failedIds: [],
            failedSent: 0,
            lastClientAt: Date.now(),
        };
        fs.mkdirSync(job.tempFolder, { recursive: true });
        jobs.set(id, job);
        metrics.jobAccepted();

        // Começa na hora se houver slot livre; senão espera na fila (status "queued").
        if (downloadQueue.submit(job) === "queued") {
            const queuePosition = downloadQueue.position(job);
            job.message = queueMessage(queuePosition);
            return res.json({ success: true, jobId: id, total: items.length, queued: true, queuePosition });
        }

        res.json({ success: true, jobId: id, total: items.length });
    } catch (err) {
        next(err);
    }
});

app.get("/api/progress/:jobId", (req: Request, res: Response) => {
    const job = jobs.get(String(req.params.jobId));
    if (!job) return res.status(404).json({ error: "Job não encontrado." });
    if (job.clients.length >= config.limits.maxSseClientsPerJob) {
        res.setHeader("Retry-After", "10");
        return res.status(429).json({ error: "Muitas conexões acompanhando este download." });
    }
    const releaseSlot = sseConnections.acquire(visitorKey(req));
    if (!releaseSlot) {
        res.setHeader("Retry-After", "10");
        return res.status(429).json({ error: "Muitas conexões abertas. Feche outras abas e tente de novo." });
    }

    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no", // desliga buffer do Nginx
    });
    job.clients.push(res);
    job.lastClientAt = Date.now();
    broadcastJob(job, res); // estado atual só para quem acabou de conectar

    // Mantém a conexão viva atrás de proxies que derrubam conexões ociosas
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
        clearInterval(ping);
        releaseSlot();
        job.clients = job.clients.filter((c) => c !== res);
        job.lastClientAt = Date.now();
    });
});

app.get("/api/download/:jobId/zip", (req: Request, res: Response) => {
    const job = jobs.get(String(req.params.jobId));
    if (!job || job.status !== "completed" || !fs.existsSync(job.zipPath)) {
        return res.status(404).send("Arquivo não encontrado ou expirado.");
    }
    // O ZIP fica guardado até o usuário descartá-lo (outra playlist, sair da página) ou expirar sem uso.
    job.lastAccess = Date.now();
    res.download(job.zipPath, job.zipName, (err) => {
        if (err && !res.headersSent) console.error("[zip send]", err);
    });
});

/**
 * Descarta o ZIP (e cancela o download, se ainda estiver rodando).
 * POST para funcionar com navigator.sendBeacon ao fechar a página. Idempotente.
 */
app.post("/api/download/:jobId/discard", (req: Request, res: Response) => {
    const job = jobs.get(String(req.params.jobId));
    if (job) removeJob(job);
    res.status(204).end();
});

app.get("/api/status", async (_req: Request, res: Response) => {
    const ytdlpVersion = await getYtDlpVersion();
    res.status(ytdlpVersion ? 200 : 503).json({
        status: ytdlpVersion ? "ok" : "degraded",
        // Em produção não expõe versão exata nem se há cookies (ajudaria a mirar falhas conhecidas).
        ...(config.isProd ? {} : { ytdlpVersion, cookiesConfigured: getCookiesFile() !== null }),
        // Produção (site público): só contagens; em desenvolvimento, por proxy (URLs sempre mascaradas).
        proxies: proxyPool().enabled ? proxyPool().stats(!config.isProd) : null,
        activeJobs: activeJobs(),
        uptime: Math.round(process.uptime()),
        turnstileSiteKey: config.turnstile.secretKey ? (config.turnstile.siteKey ?? null) : null,
    });
});

/** Métricas agregadas (Prometheus). Só totais: nada de IDs, URLs ou IPs. */
app.get("/metrics", (_req: Request, res: Response) => {
    res.type("text/plain; version=0.0.4; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(metrics.render({ activeJobs: activeJobs(), queuedJobs: downloadQueue.queuedJobs.length }));
});

app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "Rota não encontrada." });
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "Requisição muito grande." });
    if (err instanceof SyntaxError) return res.status(400).json({ error: "JSON inválido." });
    if (err instanceof PublicError) return res.status(err.status).json({ error: err.message });
    // Detalhes só no log: a mensagem pode ter caminhos, comandos ou a URL do proxy.
    const requestId = crypto.randomUUID();
    console.error(`[api] ${requestId}`, maskUrlCredentials(err?.stack || String(err)));
    res.status(500).json({ error: "Erro interno. Tente novamente mais tarde.", requestId });
});

// ---------- Boot ----------
fs.mkdirSync(config.storage.dataDir, { recursive: true });
sweepOrphans(0);
getCookiesFile();
proxyPool().startHealthChecks();

const server = app.listen(config.server.port, config.server.host, async () => {
    const version = await getYtDlpVersion();
    console.log(`Servidor em http://localhost:${config.server.port} (${config.env})`);
    console.log(`yt-dlp: ${version ?? "NÃO ENCONTRADO — defina YTDLP_PATH"} · cookies: ${getCookiesFile() ? "sim" : "não"}`);
    const pool = proxyPool();
    console.log(
        `proxies: ${pool.enabled ? `${pool.size} (checagem ${config.proxy.healthcheck ? "ligada" : "desligada"})` : "nenhum — saída direta"}` +
            ` · PO token: ${config.ytdlp.potProviderUrl ? "bgutil" : config.ytdlp.poToken ? "manual" : "não"}`
    );
    if (!fs.existsSync(path.join(config.server.publicDir, "index.html"))) {
        console.warn("Frontend não encontrado em public/. Rode `npm run build` (ou use `npm run dev`).");
    }
});

function shutdown(signal: string) {
    console.log(`${signal} recebido, encerrando...`);
    server.close(() => process.exit(0));
    for (const job of jobs.values()) removeJob(job);
    flushMetadataCache();
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
