import type { YtDlpErrorKind } from "./ytdlp";

/**
 * Decide o que fazer depois que uma tentativa de download falhou:
 * - "same": tenta de novo pelo mesmo proxy (consome uma tentativa; backoff exponencial 2/4/8 s + jitter);
 * - "swap": sai por outro proxy/sessão (conta em PROXY_MAX_SWAPS, não como tentativa);
 * - "client": tenta uma vez com outro player_client do YouTube (não consome tentativa);
 * - "fail": desiste da faixa.
 *
 * O link do áudio (googlevideo) é atrelado ao IP que fez a extração: a troca de proxy só acontece
 * entre tentativas, nunca no meio de uma.
 */

export type RetryState = {
    /** Tentativa que acabou de falhar (1 = primeira). */
    attempt: number;
    maxAttempts: number;
    swaps: number;
    maxSwaps: number;
    /** Há outro IP para onde trocar (outro proxy ou outra sessão do template)? */
    canSwap: boolean;
    /** Já repetiu um 403 no mesmo proxy. */
    forbiddenRetried: boolean;
    /** Tipos para os quais já tentou outro player_client. */
    clientRetried: ReadonlySet<YtDlpErrorKind>;
};

export type RetryStep =
    | { action: "same"; delayMs: number }
    | { action: "swap"; delayMs: number }
    | { action: "client"; playerClient: string; delayMs: number }
    | { action: "fail" };

export type FailureInfo = { kind: YtDlpErrorKind; retryable: boolean };

const backoff = (attempt: number, random: () => number) => 2000 * 2 ** Math.min(attempt - 1, 2) + Math.round(random() * 1000);

export function nextRetryStep(err: FailureInfo, s: RetryState, random: () => number = Math.random): RetryStep {
    const swapOk = s.canSwap && s.swaps < s.maxSwaps;
    const same = (): RetryStep => (s.attempt < s.maxAttempts ? { action: "same", delayMs: backoff(s.attempt, random) } : { action: "fail" });

    switch (err.kind) {
        case "bot":
        case "proxy":
            return swapOk ? { action: "swap", delayMs: Math.round(random() * 1000) } : { action: "fail" };
        case "ratelimited":
            // 429: o pool já pôs o proxy de molho; espera 5–15 s antes de sair por outro.
            return swapOk ? { action: "swap", delayMs: 5000 + Math.round(random() * 10_000) } : { action: "fail" };
        case "forbidden":
            // 403 no googlevideo: primeiro uma extração nova pelo mesmo IP; depois, outro IP.
            if (!s.forbiddenRetried && s.attempt < s.maxAttempts) return same();
            if (swapOk) return { action: "swap", delayMs: Math.round(random() * 1000) };
            return same();
        case "pot":
            // Sem PO token válido: android_vr costuma não exigir.
            return s.clientRetried.has("pot") ? same() : { action: "client", playerClient: "android_vr", delayMs: 0 };
        case "extractor":
            return s.clientRetried.has("extractor") ? { action: "fail" } : { action: "client", playerClient: "default", delayMs: 0 };
        case "network":
            return same();
        case "unknown":
            return err.retryable ? same() : { action: "fail" };
        default:
            // age, unavailable: não adianta repetir (indisponível é tratado antes, com a busca de substituto).
            return { action: "fail" };
    }
}
