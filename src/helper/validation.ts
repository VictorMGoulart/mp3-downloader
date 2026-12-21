/**
 * Validação de tudo que chega do cliente antes de ir para o yt-dlp / sistema de arquivos.
 */

const YOUTUBE_HOSTS = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
]);

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export class ValidationError extends Error {
    readonly status = 400;
}

/** Aceita apenas URLs http(s) de domínios do YouTube. Retorna a URL normalizada. */
export function parseYoutubeUrl(input: unknown): string {
    if (typeof input !== "string" || !input.trim()) {
        throw new ValidationError("URL da playlist é obrigatória.");
    }
    if (input.length > 2048) throw new ValidationError("URL muito longa.");

    let url: URL;
    try {
        url = new URL(input.trim());
    } catch {
        throw new ValidationError("URL inválida.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new ValidationError("URL inválida.");
    }
    if (!YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) {
        throw new ValidationError("Apenas links do YouTube são suportados.");
    }
    url.protocol = "https:";
    return url.toString();
}

export function isVideoId(id: unknown): id is string {
    return typeof id === "string" && VIDEO_ID.test(id);
}

/** Remove caracteres de controle, normaliza espaços e corta no tamanho máximo. */
export function cleanText(value: unknown, max = 200): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
}

/** Corta o texto em até `maxBytes` bytes de UTF-8 sem partir caracteres multibyte (nem pares substitutos). */
export function truncateUtf8(value: string, maxBytes: number): string {
    if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
    let out = "";
    let bytes = 0;
    for (const ch of value) {
        const size = Buffer.byteLength(ch, "utf8");
        if (bytes + size > maxBytes) break;
        out += ch;
        bytes += size;
    }
    return out;
}

/**
 * Nome seguro para arquivo (sem separadores, reservados do Windows ou pontos iniciais).
 * Limitado também em bytes: sistemas de arquivos aceitam 255 bytes por nome, e o yt-dlp ainda
 * acrescenta sufixos (".temp.mp3", " (2)", ".webp"). 150 caracteres de japonês dariam ~450 bytes.
 */
export function safeFilename(value: string, fallback: string, max = 150, maxBytes = 180): string {
    const cleaned = truncateUtf8(
        cleanText(value, max * 2)
            .replace(/[<>:"/\\|?*]+/g, "")
            .replace(/^[.\s]+|[.\s]+$/g, "")
            .slice(0, max),
        maxBytes
    )
        .replace(/[.\s]+$/g, "")
        .trim();
    if (!cleaned || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned)) return fallback;
    return cleaned;
}

/** "3:45" / "1:02:03" → segundos. Formato inválido ou "--:--" → undefined. */
export function parseDurationText(value: unknown): number | undefined {
    if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
    if (typeof value !== "string" || !/^\d{1,3}(:\d{1,2}){1,2}$/.test(value.trim())) return undefined;
    return value
        .trim()
        .split(":")
        .reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** Faixas por pedido de busca detalhada (o navegador divide a seleção em lotes). */
export const MAX_METADATA_IDS = 25;

/** Valida os IDs do /api/metadata. */
export function parseMetadataRequest(body: unknown): string[] {
    const { ids } = (body ?? {}) as { ids?: unknown };
    if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError("Nenhuma música informada.");
    if (ids.length > MAX_METADATA_IDS) throw new ValidationError(`Máximo de ${MAX_METADATA_IDS} músicas por busca.`);
    if (!ids.every(isVideoId)) throw new ValidationError("Lista contém um ID de vídeo inválido.");
    return [...new Set(ids)];
}

export type DownloadItem = {
    id: string;
    url: string;
    title: string;
    author: string;
    album?: string;
    /** Duração informada pelo cliente (vem da listagem). Só serve para recusar cedo; o yt-dlp confere de novo. */
    durationSeconds?: number;
};

/**
 * Valida a lista de faixas do /api/download.
 * A URL é sempre reconstruída a partir do ID — a URL enviada pelo cliente é ignorada.
 */
export function parseDownloadRequest(
    body: unknown,
    /** 0 = sem limite. */
    maxTracks = 0
): { items: DownloadItem[]; zipName: string } {
    const { videos, zipName } = (body ?? {}) as { videos?: unknown; zipName?: unknown };
    if (!Array.isArray(videos) || videos.length === 0) {
        throw new ValidationError("Nenhuma música selecionada para download.");
    }
    if (maxTracks > 0 && videos.length > maxTracks) {
        throw new ValidationError(`Máximo de ${maxTracks} músicas por download.`);
    }

    const seen = new Set<string>();
    const items: DownloadItem[] = [];
    for (const raw of videos) {
        const v = (raw ?? {}) as Record<string, unknown>;
        if (!isVideoId(v.id)) throw new ValidationError("Lista contém um ID de vídeo inválido.");
        if (seen.has(v.id)) continue;
        seen.add(v.id);
        items.push({
            id: v.id,
            url: `https://www.youtube.com/watch?v=${v.id}`,
            title: cleanText(v.title) || "Unknown Title",
            author: cleanText(v.author) || "Unknown Artist",
            album: cleanText(v.rawAlbum ?? v.album) || undefined,
            durationSeconds: parseDurationText(v.duration),
        });
    }

    return {
        items,
        zipName: safeFilename(typeof zipName === "string" ? zipName : "", "playlist", 100) + ".zip",
    };
}

