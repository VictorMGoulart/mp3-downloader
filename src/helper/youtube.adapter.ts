import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import { Video } from "../type/video.type";
import {
    albumFromDescription,
    cleanAlbum,
    cleanTrackTitle,
    isSameTrack,
    mainArtistFromText,
    metadataFromTitle,
    metadataFromYtDlp,
} from "./metadata";
import { TtlCache } from "./cache";
import { persistCache } from "./persistentCache";
import { fileSize, logStage } from "./log";
import { metrics } from "./metrics";
import { renameWithRetry, removeQuietly } from "./fsRetry";
import { writeTags } from "./tags";
import { type MusicTrack, musicNext } from "./ytmusic";
import { isVideoId } from "./validation";
import { type Lease, proxyPool } from "./proxyPool";
import { PublicError, maskUrlCredentials } from "./security";
import { type RunResult, type YtDlpErrorKind, buildArgs, classifyYtDlpError, explainYtDlpError, runYtDlp } from "./ytdlp";

export function formatDuration(seconds?: number | string | null): string {
    if (!seconds) return "--:--";
    const sec = typeof seconds === "string" ? parseInt(seconds, 10) : Math.round(seconds);
    if (isNaN(sec) || sec <= 0) return "--:--";

    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const secs = sec % 60;
    const pad = (n: number) => n.toString().padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

/** Clipe oficial (cujo áudio pode ser trocado pela versão de estúdio). */
export function isMusicVideo(rawTitle: string, channel: string): boolean {
    const channelLower = (channel || "").toLowerCase();
    if (channelLower.includes("- topic")) return false;
    if (/vevo$/i.test(channelLower)) return true;

    const clipPatterns = [
        /\b(?:official\s*(?:music\s*)?video|video\s*oficial|clipe\s*oficial|music\s*video|clipe|clip\s*oficial|visualizer|official\s*audio|lyric\s*video|mv)\b/i,
        /[([](?:official|video|clipe|mv|visualizer|audio|lyric)[)\]]/i,
    ];
    return clipPatterns.some((p) => p.test(rawTitle || ""));
}

const str = (v: unknown) => (typeof v === "string" && v.trim() && v !== "NA" ? v.trim() : undefined);

/**
 * Miniatura para a LISTA (exibida em ~40px; 80px cobre telas 2x): a menor com largura ≥ 80.
 * A capa embutida no MP3 não usa este valor — o yt-dlp escolhe a maior no --embed-thumbnail.
 */
export function pickThumbnail(item: any, id: string): string {
    if (Array.isArray(item?.thumbnails)) {
        let best: { url: string; width: number } | undefined;
        for (const t of item.thumbnails) {
            if (typeof t?.url !== "string" || !t.url || typeof t.width !== "number" || t.width < 80) continue;
            if (!best || t.width < best.width) best = t;
        }
        if (best) return best.url;
    }
    return `https://i.ytimg.com/vi/${id}/default.jpg`;
}

/** Álbum quando não há metadados: playlist de álbum oficial (OLAK5uy_) ou descrição "Provided to YouTube". */
function fallbackAlbum(item: any): string | undefined {
    if (String(item.playlist_id || "").startsWith("OLAK5uy_") && str(item.playlist_title)) {
        return cleanAlbum(String(item.playlist_title).replace(/^Album\s*-\s*/i, ""));
    }
    return albumFromDescription(item.description);
}

/** Monta um Video a partir de um item do yt-dlp (listagem rápida ou extração completa). */
export function parseYtDlpVideo(item: any): Video | null {
    if (!item) return null;
    const id = str(item.id);
    if (!id || !isVideoId(id)) return null;

    const rawTitle = str(item.title) ?? "Unknown";
    const rawChannel = str(item.channel) ?? str(item.uploader) ?? "";
    const meta = metadataFromYtDlp(item);
    const chosen = meta ?? metadataFromTitle(rawTitle, rawChannel);

    return {
        id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: chosen.title,
        author: chosen.author,
        rawTitle,
        rawChannel,
        rawArtist: str(item.artist),
        rawTrack: str(item.track),
        rawAlbum: meta?.album ?? fallbackAlbum(item),
        metadataSource: meta ? "youtube-music" : "title",
        duration: formatDuration(item.duration),
        thumbnail: pickThumbnail(item, id),
        rawJson: config.isProd ? undefined : item,
    };
}

// ---------- Resolução de metadados (em lote, com cache) ----------

/** Campos que a resolução de metadados altera — é o que fica em cache por vídeo. */
type Resolution = Pick<
    Video,
    | "id"
    | "url"
    | "author"
    | "title"
    | "rawAlbum"
    | "rawChannel"
    | "rawArtist"
    | "rawTrack"
    | "metadataSource"
    | "duration"
    | "isTopic"
    | "originalId"
    | "originalUrl"
    | "topicChannel"
    | "replaced"
    | "unavailable"
>;

const metadataCache = new TtlCache<Resolution>(
    config.ytdlp.metadataCacheSize,
    config.ytdlp.metadataCacheTtlHours * 3_600_000
);

// Persiste em disco: reinícios e deploys não obrigam a buscar de novo os metadados das mesmas faixas.
const metadataCachePersistence =
    config.ytdlp.metadataCachePersist && config.ytdlp.metadataCacheSize > 0
        ? persistCache(metadataCache, path.join(config.storage.dataDir, "metadata-cache.json"))
        : null;

/** Grava o cache de metadados agora (chamado ao encerrar o servidor). */
export function flushMetadataCache(): void {
    metadataCachePersistence?.flush();
}

function snapshot(v: Video): Resolution {
    const { id, url, author, title, rawAlbum, rawChannel, rawArtist, rawTrack, metadataSource, duration } = v;
    const { isTopic, originalId, originalUrl, topicChannel, replaced, unavailable } = v;
    return { id, url, author, title, rawAlbum, rawChannel, rawArtist, rawTrack, metadataSource, duration, isTopic, originalId, originalUrl, topicChannel, replaced, unavailable };
}

/** Aplica os metadados do próprio vídeo. Retorna true se ele tinha metadados do YouTube Music. */
export function applyVideoInfo(v: Video, info: any): boolean {
    const meta = metadataFromYtDlp(info);
    if (meta) {
        Object.assign(v, {
            author: meta.author,
            title: meta.title,
            rawAlbum: meta.album ?? albumFromDescription(info.description) ?? v.rawAlbum,
            rawArtist: str(info.artist),
            rawTrack: str(info.track),
            metadataSource: "youtube-music",
        });
        return true;
    }
    // A listagem rápida nem sempre traz o canal; com ele o fallback melhora.
    const channel = str(info?.channel) ?? str(info?.uploader);
    if (channel && channel !== v.rawChannel) {
        v.rawChannel = channel;
        Object.assign(v, metadataFromTitle(v.rawTitle, channel));
    }
    v.rawAlbum ??= fallbackAlbum(info ?? {});
    return false;
}

/** Aplica a resposta leve do YouTube Music. Só serve se for o mesmo vídeo e trouxer o álbum (faixa oficial). */
export function applyMusicTrack(v: Video, music: MusicTrack): boolean {
    if (music.videoId !== v.id || !music.album) return false;
    Object.assign(v, {
        author: music.mainArtist,
        title: cleanTrackTitle(music.title),
        rawAlbum: cleanAlbum(music.album),
        metadataSource: "youtube-music",
    });
    return true;
}

/**
 * Aplica o resultado da busca pela versão oficial, se artista e título baterem.
 * Se o original for um clipe, troca também o áudio pela versão de estúdio.
 */
export function applySearchResult(v: Video, found: any): boolean {
    const meta = metadataFromYtDlp(found);
    if (!found || !meta || !isVideoId(found.id)) return false;

    const artists = Array.isArray(found.artists) ? found.artists.filter((a: unknown) => typeof a === "string") : [];
    if (!isSameTrack({ ...meta, artists }, { author: v.author, title: v.title, channel: v.rawChannel })) return false;

    if (found.id !== v.id && isMusicVideo(v.rawTitle, v.rawChannel)) {
        v.originalUrl = v.url;
        v.originalId = v.id;
        v.id = found.id;
        v.url = `https://www.youtube.com/watch?v=${found.id}`;
        v.isTopic = true;
        v.topicChannel = str(found.channel);
        if (found.duration) v.duration = formatDuration(found.duration);
    }
    Object.assign(v, {
        author: meta.author,
        title: meta.title,
        rawAlbum: meta.album ?? albumFromDescription(found.description) ?? v.rawAlbum,
        metadataSource: "youtube-music",
    });
    return true;
}

/** IDs que o yt-dlp reportou como indisponíveis/privados/removidos no stderr. */
export function unavailableIdsFrom(stderr: string): string[] {
    const re = /ERROR: \[youtube\] ([\w-]{11}): (?:Video unavailable|Private video|This video (?:is|has been) (?:no longer available|removed|unavailable|private)|The uploader has not made this video available)/g;
    return [...new Set([...stderr.matchAll(re)].map((m) => m[1]))];
}

export type Replacement = { id: string; title: string; author: string; album?: string; duration?: string; channel?: string };

/**
 * Procura um vídeo disponível equivalente a uma faixa indisponível:
 * 1. o substituto que o próprio YouTube Music toca no lugar (endpoint `next`);
 * 2. senão, busca pela mesma faixa ("Provided to YouTube"), aceitando só se artista e título baterem.
 * Os nomes de referência vêm do YouTube Music (mais confiáveis); `hint` é o que a playlist trouxe.
 * `exclude`: IDs já tentados sem sucesso (o substituto do YouTube Music às vezes também está bloqueado).
 */
export async function findReplacement(
    id: string,
    hint: { title: string; author: string },
    signal?: AbortSignal,
    exclude: string[] = []
): Promise<Replacement | null> {
    const skip = new Set([id, ...exclude]);
    if (!config.ytdlp.musicFallback) return null;
    const music = await musicNext(id, signal);
    if (signal?.aborted) return null;
    if (music && !skip.has(music.videoId)) {
        return { id: music.videoId, title: cleanTrackTitle(music.title), author: music.artist, album: music.album };
    }

    const expected = music ? { title: cleanTrackTitle(music.title), author: music.artist } : hint;
    if (!expected.title || !expected.author || /^unknown/i.test(expected.author)) return null;

    let best: Replacement | null = null;
    await streamInfos(
        [`ytsearch5:${searchQuery(expected)}`],
        (found) => {
            if (best || !isVideoId(found?.id) || skip.has(found.id)) return;
            const meta = metadataFromYtDlp(found) ?? metadataFromTitle(str(found.title) ?? "", str(found.channel) ?? "");
            const artists = Array.isArray(found.artists) ? found.artists.filter((a: unknown) => typeof a === "string") : [];
            if (!isSameTrack({ ...meta, artists }, { ...expected, channel: str(found.channel) })) return;
            best = {
                id: found.id,
                title: meta.title,
                author: meta.author,
                album: (meta as { album?: string }).album ?? music?.album,
                duration: found.duration ? formatDuration(found.duration) : undefined,
                channel: str(found.channel),
            };
        },
        signal
    );
    return best;
}

/** Troca a faixa pelo equivalente encontrado, guardando o ID original (edições salvas continuam valendo). */
export function applyReplacement(v: Video, r: Replacement): void {
    v.originalId ??= v.id;
    v.originalUrl ??= v.url;
    v.id = r.id;
    v.url = `https://www.youtube.com/watch?v=${r.id}`;
    v.title = r.title;
    v.author = r.author;
    v.rawAlbum = r.album ?? v.rawAlbum;
    if (r.duration) v.duration = r.duration;
    if (r.channel) v.topicChannel = r.channel;
    v.metadataSource = "youtube-music";
    v.replaced = true;
    v.unavailable = false;
}

export const searchQuery = (v: Pick<Video, "author" | "title">) => `${v.author} ${v.title} "Provided to YouTube"`;

/** Extrai metadados de várias URLs/buscas num único processo (a inicialização do yt-dlp custa ~1,5 s). */
/**
 * Registra no log por que a consulta de metadados falhou (bloqueio anti-bot, 429, timeout).
 * Sem isso, as faixas só aparecem como "inferido" e não dá para saber o motivo.
 * "Vídeo indisponível" é esperado (tratado pela troca de versão) e não é registrado.
 */
function logMetadataFailure(result: RunResult) {
    if (result.aborted) return;
    if (result.timedOut) return console.warn("[metadata] tempo esgotado consultando o YouTube");
    const explained = explainYtDlpError(result.stderr);
    if (explained && !/indisponível/.test(explained)) console.warn(`[metadata] ${explained}`);
}

/**
 * Roda o yt-dlp com um proxy do pool. Se a execução inteira for barrada por bloqueio anti-bot ou
 * erro do proxy (nenhuma linha recebida), repete UMA vez por outro proxy.
 */
async function runWithProxy(
    scope: string,
    run: (lease: Lease | null) => Promise<{ result: RunResult; received: number }>
): Promise<RunResult> {
    const pool = proxyPool();
    let lease = pool.acquire(scope);
    let { result, received } = await run(lease);
    if (received === 0 && result.failure && (result.failure.kind === "bot" || result.failure.kind === "proxy") && pool.canSwap(lease)) {
        console.warn(`[${scope}] ${result.failure.kind} via ${lease?.id}; repetindo por outro proxy`);
        lease = pool.acquire(scope, lease ? [lease.id] : []);
        ({ result } = await run(lease));
    }
    return result;
}

async function streamInfos(targets: string[], onInfo: (info: any) => void, signal?: AbortSignal) {
    if (targets.length === 0) return null;
    const startedAt = Date.now();
    try {
        const result = await runWithProxy("metadata", async (lease) => {
            let received = 0;
            const result = await runYtDlp(
                buildArgs(["--skip-download", "--no-playlist", "--ignore-errors", "--dump-json"], targets, undefined, undefined, { lease }),
                {
                    timeoutMs: config.ytdlp.topicLookupTimeoutMs * targets.length,
                    signal,
                    lease,
                    onStdoutLine: (line) => {
                        try {
                            const info = JSON.parse(line);
                            received++;
                            onInfo(info);
                        } catch {
                            // linha não-JSON
                        }
                    },
                }
            );
            return { result, received };
        });
        logMetadataFailure(result);
        if (!result.aborted) {
            const ok = result.code === 0 && !result.timedOut;
            logStage({ stage: "metadata_batch", durationMs: Date.now() - startedAt, ok, items: targets.length });
        }
        return result;
    } catch (err) {
        console.warn("[metadata]", (err as Error).message);
        return null;
    }
}

export type OnResolved = (originalId: string, video: Video) => void;

/** Consultas leves ao YouTube Music em paralelo, por lote. */
const MUSIC_LOOKUP_CONCURRENCY = 5;
/** Sem resposta nesta quantidade de consultas do lote, desiste delas (o YouTube Music está fora ou bloqueando). */
const MUSIC_LOOKUP_MAX_FAILURES = 3;

/**
 * Resolve um lote de faixas, da consulta mais barata para a mais cara (o proxy é cobrado por GB):
 * 1. YouTube Music: uma requisição pequena por faixa, sem yt-dlp — resolve as faixas oficiais;
 * 2. só se ele não respondeu pela faixa: metadados do próprio vídeo, pelo yt-dlp;
 * 3. para as que continuam sem metadados, busca a versão oficial ("Provided to YouTube") em lote;
 * 4. o resto fica com o que foi inferido do título.
 */
async function resolveChunk(chunk: Video[], onResolved: OnResolved, signal?: AbortSignal): Promise<void> {
    const done = new Set<Video>();
    const finish = (v: Video, originalId: string, cache = true) => {
        done.add(v);
        if (cache) metadataCache.set(originalId, snapshot(v));
        metrics.track("metadata", v.metadataSource === "youtube-music");
        onResolved(originalId, v);
    };

    // Vídeos que o YouTube Music conhece mas sem álbum (clipes, envios de usuários): a página do vídeo
    // dificilmente teria mais dados, então vão direto para a busca pela versão oficial.
    const known = new Set<Video>();
    let failures = 0;
    if (config.ytdlp.musicFallback) {
        const startedAt = Date.now();
        await mapConcurrent(chunk, MUSIC_LOOKUP_CONCURRENCY, async (v) => {
            if (signal?.aborted || failures >= MUSIC_LOOKUP_MAX_FAILURES) return;
            const music = await musicNext(v.id, signal);
            if (signal?.aborted) return;
            if (!music) failures++;
            else if (applyMusicTrack(v, music)) finish(v, v.id);
            else if (music.videoId === v.id) known.add(v);
        });
        if (signal?.aborted) return;
        logStage({ stage: "metadata_music", durationMs: Date.now() - startedAt, ok: failures === 0, items: done.size });
    }

    const unknown = chunk.filter((v) => !done.has(v) && !known.has(v));
    const byId = new Map(unknown.map((v) => [v.id, v]));
    const received = new Set<string>();
    const infos = await streamInfos(
        unknown.map((v) => v.url),
        (info) => {
            const v = byId.get(info?.id);
            if (v) received.add(v.id);
            if (v && !done.has(v) && applyVideoInfo(v, info)) finish(v, v.id);
        },
        signal
    );
    if (signal?.aborted) return;

    // Vídeos que o YouTube diz estar indisponíveis: troca pelo equivalente do YouTube Music.
    const unavailableIds = new Set(unavailableIdsFrom(infos?.stderr ?? ""));
    await Promise.all(
        unknown
            .filter((v) => !received.has(v.id) && unavailableIds.has(v.id))
            .map(async (v) => {
                const originalId = v.id;
                const found = await findReplacement(v.id, { title: v.title, author: v.author }, signal);
                if (signal?.aborted) return;
                if (found) applyReplacement(v, found);
                else v.unavailable = true;
                finish(v, originalId);
            })
    );
    if (signal?.aborted) return;

    const rest = chunk.filter((v) => !done.has(v));
    const byQuery = new Map(rest.map((v) => [searchQuery(v), v]));
    const search = await streamInfos(
        [...byQuery.keys()].map((q) => `ytsearch1:${q}`),
        (found) => {
            // Em buscas, o yt-dlp devolve a consulta de origem em `playlist`.
            const v = byQuery.get(found?.playlist);
            if (!v || done.has(v)) return;
            const originalId = v.id;
            if (applySearchResult(v, found)) finish(v, originalId);
        },
        signal
    );
    if (signal?.aborted) return;

    // Só guarda "não encontrado" em cache se a busca rodou sem falhas (evita cachear erro de rede).
    const searchOk = search !== null && search.code === 0 && !search.timedOut;
    for (const v of rest) {
        if (done.has(v)) continue;
        v.metadataSource = "title";
        finish(v, v.id, searchOk);
    }
}

async function mapConcurrent<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await fn(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

/**
 * Faixas listadas recentemente que ainda não têm metadados completos. A busca detalhada só aceita IDs
 * daqui: os nomes usados nela vêm do YouTube (não do navegador, que poderia envenenar o cache de todos)
 * e ninguém gasta o proxy consultando vídeos avulsos.
 */
const listedVideos = new TtlCache<Video>(20_000, 6 * 3_600_000);

/** Álbum oficial: a própria listagem já traz artista (canal), faixa e álbum — nada a buscar. */
export function isListingComplete(v: Video): boolean {
    const artist = mainArtistFromText(v.rawChannel);
    return Boolean(v.rawAlbum && v.rawChannel && v.author === artist && !/^(?:release|various artists)$/i.test(artist));
}

/** Lista rápida da playlist. Aplica o cache e marca como "basic" o que ainda tem dados a buscar. */
export async function listPlaylist(url: string, signal?: AbortSignal): Promise<Video[]> {
    const videos: Video[] = [];
    const seen = new Set<string>();
    const startedAt = Date.now();

    const result = await runWithProxy("playlist", async (lease) => {
        const result = await runYtDlp(
            buildArgs(
                [
                    "--flat-playlist",
                    "--ignore-errors",
                    "--dump-json",
                    ...(config.limits.maxPlaylistItems > 0 ? ["--playlist-end", String(config.limits.maxPlaylistItems)] : []),
                ],
                url,
                undefined,
                undefined,
                { lease }
            ),
            {
                timeoutMs: config.ytdlp.playlistTimeoutMs,
                signal,
                lease,
                onStdoutLine: (line) => {
                    try {
                        const video = parseYtDlpVideo(JSON.parse(line));
                        if (video && !seen.has(video.id)) {
                            seen.add(video.id);
                            videos.push(video);
                        }
                    } catch {
                        // linha não-JSON
                    }
                },
            }
        );
        return { result, received: videos.length };
    });

    if (!result.aborted) {
        logStage({ stage: "list", durationMs: Date.now() - startedAt, ok: videos.length > 0, items: videos.length });
    }
    if (videos.length === 0) {
        if (result.aborted) return [];
        if (result.timedOut) throw new PublicError("Tempo esgotado ao buscar a playlist.", 504);
        const explained = explainYtDlpError(result.stderr);
        if (explained) throw new PublicError(explained, 502);
        if (result.code !== 0) console.error("[yt-dlp playlist]", maskUrlCredentials(result.stderr.slice(-1000)));
        return [];
    }

    for (const v of videos) {
        if (v.metadataSource === "youtube-music") continue;
        const cached = metadataCache.get(v.id);
        if (cached) Object.assign(v, cached);
        else if (isListingComplete(v)) v.metadataSource = "youtube-music";
        else if (config.ytdlp.topicLookup) {
            v.metadataSource = "basic";
            listedVideos.set(v.id, { ...v, rawJson: undefined });
        }
    }
    return videos;
}

/**
 * Busca os metadados das faixas "basic", em lotes paralelos e na ordem da playlist.
 * `onResolved` é chamado assim que cada faixa fica pronta (com o ID original, pois o ID pode mudar).
 */
export async function enrichPlaylist(videos: Video[], onResolved: OnResolved, signal?: AbortSignal): Promise<void> {
    const pending = videos.filter((v) => v.metadataSource === "basic");
    await mapConcurrent(chunk(pending, config.ytdlp.metadataBatchSize), config.ytdlp.topicLookupConcurrency, (c) =>
        resolveChunk(c, onResolved, signal)
    );
}

/**
 * Busca detalhada das faixas pedidas (as selecionadas), pelo ID que tinham na listagem.
 * IDs que não foram listados há pouco são ignorados.
 */
export async function lookupMetadata(ids: string[], onResolved: OnResolved, signal?: AbortSignal): Promise<void> {
    const videos: Video[] = [];
    for (const id of new Set(ids)) {
        const listed = listedVideos.get(id);
        if (!listed) continue;
        const cached = metadataCache.get(id);
        if (cached) onResolved(id, { ...listed, ...cached });
        else videos.push({ ...listed });
    }
    await enrichPlaylist(videos, onResolved, signal);
}

/** Lista + metadados de uma vez (usado pela CLI). */
export async function getPlaylist(url: string): Promise<Video[]> {
    const videos = await listPlaylist(url);
    await enrichPlaylist(videos, () => {});
    // Após trocar para a versão oficial, dois itens podem apontar para o mesmo ID.
    const unique = new Map(videos.map((v) => [v.id, v]));
    return [...unique.values()];
}

export interface DownloadCallbacks {
    onProgress?: (percent: number, rawMessage: string) => void;
    /** Cancela o download em andamento (mata o yt-dlp). */
    signal?: AbortSignal;
    /** Número da tentativa (1 = primeira), só para logs/métricas. */
    attempt?: number;
    /** Proxy desta tentativa (o mesmo IP do começo ao fim: o link do áudio é atrelado a ele). */
    lease?: Lease | null;
    /** Força outro player_client nesta tentativa (após erro de PO token/extrator). */
    playerClient?: string;
}

const PROGRESS_RE = /\[download\]\s+([\d.]+)%/;

/**
 * Falha de download. `retryable` indica se vale tentar de novo (403 passageiro, timeout,
 * arquivo bloqueado no Windows...) ou não (vídeo privado, cancelamento). `swapProxy`: a próxima
 * tentativa deve sair por outro proxy (bloqueio anti-bot, 429, proxy fora do ar).
 */
export class DownloadError extends Error {
    constructor(
        message: string,
        readonly retryable: boolean,
        /** O vídeo não existe mais/está privado: vale procurar um equivalente. */
        readonly unavailable = false,
        readonly kind: YtDlpErrorKind = "unknown",
        readonly swapProxy = false
    ) {
        super(message);
        this.name = "DownloadError";
    }
}

/** Erros locais (não do YouTube) que costumam passar numa nova tentativa. */
const TRANSIENT_RE =
    /WinError (5|32)\b|Permission denied|Acesso negado|being used by another process|Postprocessing/i;

export function classifyYtDlpFailure(stderr: string, code: number | null): DownloadError {
    const f = classifyYtDlpError(stderr);
    if (f.kind !== "unknown") {
        // Sem proxy para trocar, bloqueio/429 não melhoram tentando de novo agora (decisão do chamador).
        const retryable = f.retryable && !f.swapProxy;
        const message = ["forbidden", "network"].includes(f.kind) ? `${f.hint} (${lastError(stderr)})` : f.hint;
        return new DownloadError(message, retryable, f.kind === "unavailable", f.kind, f.swapProxy);
    }
    return new DownloadError(`yt-dlp saiu com código ${code}: ${lastError(stderr)}`, TRANSIENT_RE.test(stderr));
}

// A mensagem vai para o navegador (SSE): nunca pode levar usuário/senha do proxy.
const lastError = (stderr: string) =>
    maskUrlCredentials(stderr.trim().split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() ?? stderr.slice(-300).trim());

/** O yt-dlp não conseguiu trocar o arquivo final (bloqueado no Windows)? */
const LOCKED_RENAME_RE = /WinError (5|32)\b|Permission denied|Acesso negado|being used by another process/i;

/** Apaga sobras de uma tentativa (.part, .webm, .temp.mp3, thumbnails...). Mantém outros MP3 do job. */
export function removePartialFiles(folder: string, filename: string, keepMp3 = false): void {
    let files: string[];
    try {
        files = fs.readdirSync(folder);
    } catch {
        return;
    }
    for (const file of files) {
        if (!file.startsWith(`${filename}.`)) continue;
        if (keepMp3 && file === `${filename}.mp3`) continue;
        removeQuietly(path.join(folder, file));
    }
}

/**
 * Caminho para o `-o` do yt-dlp. O `-o` é um template: `%(campo)s` no nome da faixa (título editado
 * pelo usuário) seria expandido pelo yt-dlp, então todo `%` literal vira `%%`.
 * `filename` deve vir de `safeFilename` (já sem separadores e limitado em bytes).
 */
export function outputTemplate(folder: string, filename: string): string {
    return `${path.join(folder, filename).replace(/%/g, "%%")}.%(ext)s`;
}

/** Filtro do yt-dlp que pula vídeos longos demais (e transmissões ao vivo, que não terminam). */
export function durationFilter(maxSeconds: number): string[] {
    return maxSeconds > 0 ? ["--match-filter", `!is_live & duration <=? ${maxSeconds}`] : [];
}

const FILTERED_RE = /does not pass filter/i;

export const durationLimitMessage = (maxSeconds: number) =>
    `Faixa mais longa que o limite de ${Math.round(maxSeconds / 60)} min do servidor.`;

/** Baixa uma faixa como MP3 com as tags informadas. Entradas já devem estar validadas. */
export async function downloadMP3(
    url: string,
    filename: string,
    downloadFolder: string,
    author: string,
    title: string,
    album?: string,
    callbacks?: DownloadCallbacks
): Promise<void> {
    const args = buildArgs(
        [
            "--newline",
            "--no-playlist",
            "-x",
            "--audio-format",
            "mp3",
            "--audio-quality",
            "0",
            "--embed-thumbnail",
            "--no-keep-video",
            // Só áudio (opus 251 / m4a 140): nunca baixa vídeo à toa — economiza banda do proxy.
            "-f",
            "bestaudio[acodec!=none][vcodec=none]/251/140/bestaudio/best",
            "--concurrent-fragments",
            "1",
            ...durationFilter(config.limits.maxVideoDurationSeconds),
            "-o",
            outputTemplate(downloadFolder, filename),
        ],
        url,
        undefined,
        undefined,
        { lease: callbacks?.lease, playerClient: callbacks?.playerClient }
    );

    let filtered = false;
    const onLine = (line: string) => {
        if (FILTERED_RE.test(line)) filtered = true;
        const m = line.match(PROGRESS_RE);
        if (m && callbacks?.onProgress) callbacks.onProgress(parseFloat(m[1]), line.trim());
    };

    const startedAt = Date.now();
    const result = await runYtDlp(args, {
        timeoutMs: config.ytdlp.downloadTimeoutMs,
        kind: "download",
        onStdoutLine: onLine,
        onStderrLine: onLine,
        signal: callbacks?.signal,
        lease: callbacks?.lease,
    });

    if (result.aborted) throw new DownloadError("Download cancelado.", false);

    const file = path.join(downloadFolder, `${filename}.mp3`);
    const logDownload = (ok: boolean) =>
        logStage({
            stage: "download",
            durationMs: Date.now() - startedAt,
            ok,
            attempt: callbacks?.attempt,
            bytes: ok ? fileSize(file) : undefined,
        });
    if (result.timedOut) {
        logDownload(false);
        throw new DownloadError("Tempo esgotado no download.", true, false, "network");
    }
    // Pulado pelo --match-filter: o yt-dlp sai com código 0 sem gerar arquivo.
    if (filtered) {
        logDownload(false);
        throw new DownloadError(durationLimitMessage(config.limits.maxVideoDurationSeconds), false);
    }

    if (result.code !== 0) {
        // O áudio já foi convertido e só a troca final do arquivo falhou (antivírus/indexador do Windows
        // segurando o arquivo): conclui a troca aqui em vez de baixar tudo de novo.
        const recovered = LOCKED_RENAME_RE.test(result.stderr) && (await recoverLockedRename(downloadFolder, filename));
        if (!recovered) {
            logDownload(false);
            throw classifyYtDlpFailure(result.stderr, result.code);
        }
    }

    if (!fs.existsSync(file)) {
        logDownload(false);
        throw new DownloadError("Arquivo MP3 não foi gerado.", true);
    }
    logDownload(true);
    // Tags editadas pelo usuário são gravadas direto com o ffmpeg (o yt-dlp gravaria as do YouTube).
    const tagsStartedAt = Date.now();
    try {
        await writeTags(file, { title, artist: author, album });
        logStage({ stage: "tags", durationMs: Date.now() - tagsStartedAt, ok: true });
    } catch (err) {
        logStage({ stage: "tags", durationMs: Date.now() - tagsStartedAt, ok: false });
        throw new DownloadError(`Falha ao gravar as tags: ${(err as Error).message}`, true);
    }
}

/** Termina a troca `<nome>.temp.mp3` → `<nome>.mp3` que o yt-dlp não conseguiu fazer. */
async function recoverLockedRename(folder: string, filename: string): Promise<boolean> {
    const file = path.join(folder, `${filename}.mp3`);
    const temp = path.join(folder, `${filename}.temp.mp3`);
    try {
        if (fs.existsSync(temp)) await renameWithRetry(temp, file);
        return fs.existsSync(file);
    } catch {
        // Não deu para trocar: fica com o MP3 sem a capa, se ele existir.
        removeQuietly(temp);
        return fs.existsSync(file);
    }
}
