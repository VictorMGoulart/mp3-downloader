import { ProxyAgent, fetch as undiciFetch } from "undici";
import { config } from "../config";
import { isVideoId, parseDurationText } from "./validation";
import { maskSecrets, proxyPool } from "./proxyPool";

/**
 * Consulta à API interna do YouTube Music (a mesma que o player web usa).
 *
 * Quando uma faixa de playlist fica indisponível (relançamento, troca de distribuidora, bloqueio
 * regional), o YouTube Music toca no lugar um vídeo equivalente — por isso o link "muda" ao abrir.
 * O endpoint `next` devolve esse substituto e, mesmo sem substituto, título/artista/álbum da faixa.
 */

export type MusicTrack = {
    videoId: string;
    title: string;
    artist: string;
    /** Cada artista separado; o primeiro é o principal ("Simon & Garfunkel" é um só e fica inteiro). */
    artists: string[];
    album?: string;
    durationSeconds?: number;
};

const API = "https://music.youtube.com/youtubei/v1";
/** Filtro "Músicas" da busca do YouTube Music (só faixas oficiais, com álbum). */
const SONGS_FILTER = "EgWKAQIIAWoMEA4QChADEAQQCRAF";
const TIMEOUT_MS = 8_000;
const CLIENT = { clientName: "WEB_REMIX", clientVersion: "1.20241111.01.00", hl: "en", gl: "US" };

function findKey(obj: unknown, key: string, depth = 0): any {
    if (!obj || typeof obj !== "object" || depth > 40) return undefined;
    const rec = obj as Record<string, unknown>;
    if (rec[key] !== undefined) return rec[key];
    for (const value of Object.values(rec)) {
        const found = findKey(value, key, depth + 1);
        if (found !== undefined) return found;
    }
    return undefined;
}

const runsText = (runs: unknown): string[] =>
    Array.isArray(runs) ? runs.map((r) => (typeof r?.text === "string" ? r.text : "")) : [];

/** Extrai a faixa tocada (primeiro item da fila) da resposta do `next`. */
export function parseNextResponse(json: unknown): MusicTrack | null {
    const item = findKey(json, "playlistPanelVideoRenderer");
    const videoId = item?.videoId ?? item?.navigationEndpoint?.watchEndpoint?.videoId;
    if (!isVideoId(videoId)) return null;

    const title = runsText(item.title?.runs).join("").trim();
    // longBylineText: "Artista • Álbum • Ano" (vídeos comuns: "Canal • views • ano")
    const parts = runsText(item.longBylineText?.runs)
        .join("")
        .split(" • ")
        .map((p) => p.trim())
        .filter(Boolean);
    const artist = parts[0] ?? "";
    if (!title || !artist) return null;
    // Cada artista vem num trecho próprio, separado por trechos " & " / ", ".
    const runs = item.longBylineText?.runs;
    const linked = textsLinkedTo(runs, "ARTIST");
    const artists = linked.length ? linked : [runsText(runs)[0].split(" • ")[0].trim() || artist];
    // Só confia no álbum quando o link aponta para uma página de álbum.
    return { videoId, title, artist, artists, album: textsLinkedTo(runs, "ALBUM")[0] };
}

/** Trechos cujo link leva a uma página de artista ou de álbum. */
function textsLinkedTo(runs: unknown, page: "ARTIST" | "ALBUM"): string[] {
    if (!Array.isArray(runs)) return [];
    return runs
        .filter(
            (r) =>
                r?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig
                    ?.pageType === `MUSIC_PAGE_TYPE_${page}`
        )
        .map((r) => (typeof r.text === "string" ? r.text.trim() : ""))
        .filter(Boolean);
}

/** Junta todos os valores de uma chave, em qualquer profundidade. */
function findAll(obj: unknown, key: string, out: any[] = [], depth = 0): any[] {
    if (!obj || typeof obj !== "object" || depth > 40) return out;
    for (const [k, value] of Object.entries(obj)) {
        if (k === key) out.push(value);
        else findAll(value, key, out, depth + 1);
    }
    return out;
}

/** Extrai as músicas da resposta do `search` (só as que têm artista e álbum). */
export function parseSearchResponse(json: unknown): MusicTrack[] {
    const tracks: MusicTrack[] = [];
    for (const item of findAll(json, "musicResponsiveListItemRenderer")) {
        const columns: any[] = (Array.isArray(item?.flexColumns) ? item.flexColumns : []).map(
            (c: any) => c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? []
        );
        const titleRuns = columns[0];
        const videoId = item?.playlistItemData?.videoId ?? titleRuns?.[0]?.navigationEndpoint?.watchEndpoint?.videoId;
        const title = runsText(titleRuns).join("").trim();
        const details = columns.slice(1).flat();
        const album = textsLinkedTo(details, "ALBUM")[0];
        // Artistas sem página própria não têm link: usa o começo da linha ("Artista • Álbum • 3:45").
        const linked = textsLinkedTo(details, "ARTIST");
        const first = runsText(details)[0]?.trim();
        const artists = linked.length ? linked : first && first !== album && !/^song$/i.test(first) ? [first] : [];
        if (!isVideoId(videoId) || !title || !album || !artists.length) continue;
        const durationSeconds = runsText(details).map((t) => parseDurationText(t)).find((d) => d !== undefined);
        tracks.push({ videoId, title, artist: artists.join(", "), artists, album, durationSeconds });
    }
    return tracks;
}

/** Agentes por URL de proxy (cada sessão sticky tem a sua URL). Poucos: os mais antigos são fechados. */
const agents = new Map<string, ProxyAgent>();
const MAX_AGENTS = 16;

/**
 * Agente para sair pelo mesmo proxy do yt-dlp. Sem ele, esta consulta sairia direto do servidor,
 * e IPs de datacenter costumam ser bloqueados pelo YouTube. Só proxies HTTP(S) — a config recusa
 * SOCKS com o fallback do YouTube Music ligado (o suporte a SOCKS do undici ainda é experimental).
 */
export function proxyAgentFor(proxy: string | undefined): ProxyAgent | null {
    if (!proxy || !/^https?:\/\//i.test(proxy)) return null;
    let agent = agents.get(proxy);
    if (agent) {
        agents.delete(proxy);
    } else {
        agent = new ProxyAgent(proxy);
    }
    agents.set(proxy, agent);
    while (agents.size > MAX_AGENTS) {
        const [oldUrl, old] = agents.entries().next().value as [string, ProxyAgent];
        agents.delete(oldUrl);
        void old.close().catch(() => {});
    }
    return agent;
}

type Attempt = { json?: unknown; retry: boolean };

async function post(path: string, body: object, label: string, signal?: AbortSignal): Promise<Attempt> {
    const pool = proxyPool();
    const lease = pool.acquire("ytmusic");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const started = Date.now();
    try {
        const res = await undiciFetch(`${API}/${path}?prettyPrint=false`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: "https://music.youtube.com" },
            body: JSON.stringify({ ...body, context: { client: CLIENT } }),
            signal: ctrl.signal,
            dispatcher: proxyAgentFor(lease?.url) ?? undefined,
        });
        if (!res.ok) {
            await res.body?.cancel();
            // 403/429: o pool troca de IP (sessão), então vale repetir.
            const blocked = res.status === 429 || res.status === 403;
            pool.report(lease, res.status === 429 ? "ratelimited" : res.status === 403 ? "forbidden" : "fatal");
            console.warn(`[ytmusic] ${label}: HTTP ${res.status}`);
            return { retry: blocked && pool.canSwap(lease) };
        }
        const json = await res.json();
        pool.report(lease, "ok", Date.now() - started);
        return { json, retry: false };
    } catch (err) {
        if (signal?.aborted) return { retry: false };
        const message = maskSecrets((err as Error).message);
        const proxyFault = /proxy|tunnel|407/i.test(message);
        pool.report(lease, proxyFault ? "proxy" : "network");
        console.warn(`[ytmusic] ${label}: ${message}`);
        return { retry: proxyFault && pool.canSwap(lease) };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }
}

/** Consulta a API, repetindo uma vez se o IP foi bloqueado. Nunca lança: sem resposta, retorna undefined. */
async function request(path: string, body: object, label: string, signal?: AbortSignal): Promise<unknown> {
    if (!config.ytdlp.musicFallback || signal?.aborted) return undefined;
    let attempt = await post(path, body, label, signal);
    if (attempt.json === undefined && attempt.retry && !signal?.aborted) attempt = await post(path, body, label, signal);
    return attempt.json;
}

/** Faixa que o YouTube Music tocaria para este ID. Nunca lança: em falha retorna null. */
export async function musicNext(videoId: string, signal?: AbortSignal): Promise<MusicTrack | null> {
    return parseNextResponse(await request("next", { videoId, isAudioOnly: true }, videoId, signal));
}

/** Busca músicas oficiais. [] = nada encontrado; null = o YouTube Music não respondeu. */
export async function musicSearch(query: string, signal?: AbortSignal): Promise<MusicTrack[] | null> {
    const json = await request("search", { query, params: SONGS_FILTER }, "busca", signal);
    // Só os primeiros: mais abaixo aparecem covers e versões alternativas.
    return json === undefined ? null : parseSearchResponse(json).slice(0, 5);
}
