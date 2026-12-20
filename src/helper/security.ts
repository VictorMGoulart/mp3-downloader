import type { NextFunction, Request, Response } from "express";
import { fetch } from "undici";

/**
 * Esconde credenciais embutidas em URLs (`http://usuario:senha@host` → `http://***@host`).
 * Use em tudo que vai para log ou para o cliente: mensagens de erro, stderr do yt-dlp etc.
 * O proxy residencial (YTDLP_PROXY) costuma ter usuário e senha na própria URL.
 */
export function maskUrlCredentials(text: string): string {
    if (!text) return text;
    return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"<>]+@/gi, "$1***@");
}

/** Erro cuja mensagem pode ir para o cliente (as demais viram uma mensagem genérica). */
export class PublicError extends Error {
    constructor(
        message: string,
        readonly status = 500
    ) {
        super(message);
        this.name = "PublicError";
    }
}

// ---------- Cloudflare Turnstile ----------
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileResult = { ok: true } | { ok: false; reason: "missing" | "invalid" | "unavailable" };

/**
 * Valida o token do widget Turnstile no servidor da Cloudflare.
 * Falha fechada: se a Cloudflare não responder, o download é recusado (com outro status, para o usuário tentar de novo).
 */
export async function verifyTurnstile(
    token: unknown,
    secret: string,
    remoteIp?: string,
    { timeoutMs = 5000, fetchImpl = fetch as unknown as typeof globalThis.fetch } = {}
): Promise<TurnstileResult> {
    if (typeof token !== "string" || !token || token.length > 2048) return { ok: false, reason: "missing" };
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set("remoteip", remoteIp);
    try {
        const res = await fetchImpl(SITEVERIFY_URL, {
            method: "POST",
            body,
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { ok: false, reason: "unavailable" };
        const data = (await res.json()) as { success?: boolean };
        return data?.success === true ? { ok: true } : { ok: false, reason: "invalid" };
    } catch {
        return { ok: false, reason: "unavailable" };
    }
}

// ---------- Cabeçalhos de segurança ----------
/**
 * CSP do app. Miniaturas vêm do YouTube (i.ytimg.com) e do YouTube Music (googleusercontent / ggpht);
 * a fonte Inter vem do Google Fonts; o Turnstile (opcional) carrega script e iframe da Cloudflare.
 */
export const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "img-src 'self' https://i.ytimg.com https://*.ytimg.com https://*.googleusercontent.com https://*.ggpht.com data:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "script-src 'self' https://challenges.cloudflare.com",
    "frame-src https://challenges.cloudflare.com",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
].join("; ");

export const PERMISSIONS_POLICY = [
    "accelerometer=()",
    "autoplay=()",
    "camera=()",
    "display-capture=()",
    "geolocation=()",
    "gyroscope=()",
    "magnetometer=()",
    "microphone=()",
    "midi=()",
    "payment=()",
    "usb=()",
    "interest-cohort=()",
].join(", ");

/** Equivalente enxuto do helmet, com a política acima. `hsts` só em produção (atrás de HTTPS). */
export function securityHeaders({ hsts = false } = {}) {
    return (_req: Request, res: Response, next: NextFunction) => {
        res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
        res.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("X-DNS-Prefetch-Control", "off");
        res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
        if (hsts) res.setHeader("Strict-Transport-Security", "max-age=15552000");
        next();
    };
}
