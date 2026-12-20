import { ApiError } from "../api";

export { parseRetryAfter } from "../api";

/**
 * Textos de erro da interface, num só lugar. A origem é o status HTTP (e Retry-After) devolvido pela
 * API; a mensagem do servidor só é usada quando não há um texto melhor para o caso.
 */
export type UiErrorKind = "busy" | "rateLimit" | "diskFull" | "network" | "notFound" | "invalid" | "generic";

export type UiError = {
    kind: UiErrorKind;
    title: string;
    message: string;
    /** Segundos até poder tentar de novo (Retry-After), quando o servidor informou. */
    retryAfter?: number;
};

export const UI_TEXT = {
    network: "Não foi possível conectar ao servidor. Verifique sua conexão.",
    busy: "O servidor está ocupado com outros downloads.",
    rateLimit: "Muitas requisições em pouco tempo.",
    diskFull: "O servidor está sem espaço em disco no momento. Isso não é um problema com a sua playlist.",
    zipExpired: "O ZIP expirou no servidor. Baixe as músicas novamente.",
    connectionLost: "Conexão com o servidor perdida. O download foi interrompido.",
    jobGone: "O download anterior não está mais disponível no servidor.",
    clipboardDenied: "Sem permissão para ler a área de transferência. Cole o link com Ctrl+V.",
    clipboardEmpty: "A área de transferência não tem um link do YouTube.",
    waitCurrentJob: "Aguarde o download atual terminar antes de buscar outra playlist.",
    playlistFailed: "Falha ao buscar a playlist.",
    downloadFailed: "Falha ao iniciar o download.",
} as const;

const DISK_RE = /espa[çc]o em disco|disk/i;

/** "30 s", "2 min", "1 h". */
export function formatWait(seconds: number): string {
    if (seconds < 60) return `${Math.max(0, Math.ceil(seconds))} s`;
    if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
    return `${Math.ceil(seconds / 3600)} h`;
}

export function toUiError(err: unknown, fallback: string = UI_TEXT.downloadFailed): UiError {
    if (!(err instanceof ApiError)) {
        return { kind: "generic", title: "Erro", message: err instanceof Error && err.message ? err.message : fallback };
    }
    const { status, retryAfter } = err;
    if (status === 0) return { kind: "network", title: "Sem conexão", message: UI_TEXT.network };
    if (status === 503 && DISK_RE.test(err.message)) {
        return { kind: "diskFull", title: "Servidor sem espaço", message: UI_TEXT.diskFull, retryAfter };
    }
    if (status === 503) return { kind: "busy", title: "Servidor ocupado", message: UI_TEXT.busy, retryAfter };
    if (status === 429) return { kind: "rateLimit", title: "Limite atingido", message: UI_TEXT.rateLimit, retryAfter };
    if (status === 404) return { kind: "notFound", title: "Não encontrado", message: err.message || fallback };
    if (status === 400 || status === 413) return { kind: "invalid", title: "Pedido inválido", message: err.message || fallback };
    return { kind: "generic", title: "Erro", message: err.message || fallback };
}

/** Texto de uma linha para toasts (inclui a espera, quando houver). */
export function uiErrorText(error: UiError): string {
    const wait = error.retryAfter ? ` Tente de novo em ${formatWait(error.retryAfter)}.` : "";
    return error.kind === "busy" || error.kind === "rateLimit" ? `${error.message}${wait}` : error.message;
}

/** Erros transitórios: vale mostrar contagem regressiva e "Tentar de novo". */
export const isRetryable = (e: UiError) => e.kind === "busy" || e.kind === "rateLimit" || e.kind === "network" || e.kind === "diskFull";
