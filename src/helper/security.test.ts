import { describe, expect, it, vi } from "vitest";
import { CONTENT_SECURITY_POLICY, maskUrlCredentials, securityHeaders, verifyTurnstile } from "./security";

describe("maskUrlCredentials", () => {
    it("esconde usuário e senha de URLs", () => {
        expect(maskUrlCredentials("ERROR: Unable to connect to proxy http://joao:s3cr3t@proxy.exemplo.com:8080 (timeout)")).toBe(
            "ERROR: Unable to connect to proxy http://***@proxy.exemplo.com:8080 (timeout)"
        );
        expect(maskUrlCredentials("socks5h://user-session-abc:pw@gate.io:7000")).toBe("socks5h://***@gate.io:7000");
    });

    it("não altera URLs sem credenciais nem texto comum", () => {
        const text = "Baixando https://www.youtube.com/watch?v=abc · contato: a@b.com";
        expect(maskUrlCredentials(text)).toBe(text);
        expect(maskUrlCredentials("")).toBe("");
    });

    it("mascara várias ocorrências", () => {
        expect(maskUrlCredentials("http://a:b@x https://c:d@y")).toBe("http://***@x https://***@y");
    });
});

describe("verifyTurnstile", () => {
    const fakeFetch = (impl: () => Promise<Response>) => vi.fn(impl) as unknown as typeof fetch;

    it("sem token nem consulta a Cloudflare", async () => {
        const f = fakeFetch(async () => new Response("{}"));
        expect(await verifyTurnstile(undefined, "secret", undefined, { fetchImpl: f })).toEqual({ ok: false, reason: "missing" });
        expect(f).not.toHaveBeenCalled();
    });

    it("aceita token válido e envia segredo, token e IP", async () => {
        const f = fakeFetch(async () => new Response(JSON.stringify({ success: true })));
        expect(await verifyTurnstile("tok", "secret", "1.2.3.4", { fetchImpl: f })).toEqual({ ok: true });
        const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
        const body = init.body as URLSearchParams;
        expect(body.get("secret")).toBe("secret");
        expect(body.get("response")).toBe("tok");
        expect(body.get("remoteip")).toBe("1.2.3.4");
    });

    it("token recusado", async () => {
        const f = fakeFetch(async () => new Response(JSON.stringify({ success: false })));
        expect(await verifyTurnstile("tok", "secret", undefined, { fetchImpl: f })).toEqual({ ok: false, reason: "invalid" });
    });

    it("falha fechada quando a Cloudflare não responde", async () => {
        const f = fakeFetch(async () => {
            throw new Error("timeout");
        });
        expect(await verifyTurnstile("tok", "secret", undefined, { fetchImpl: f })).toEqual({ ok: false, reason: "unavailable" });
        const err500 = fakeFetch(async () => new Response("", { status: 500 }));
        expect(await verifyTurnstile("tok", "secret", undefined, { fetchImpl: err500 })).toEqual({
            ok: false,
            reason: "unavailable",
        });
    });
});

describe("securityHeaders", () => {
    it("define CSP, Permissions-Policy e COOP", () => {
        const headers: Record<string, string> = {};
        const res = { setHeader: (k: string, v: string) => (headers[k] = v) };
        const next = vi.fn();
        securityHeaders({ hsts: true })({} as never, res as never, next);
        expect(next).toHaveBeenCalled();
        expect(headers["Content-Security-Policy"]).toBe(CONTENT_SECURITY_POLICY);
        expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
        expect(headers["Permissions-Policy"]).toContain("camera=()");
        expect(headers["Cross-Origin-Opener-Policy"]).toBe("same-origin");
        expect(headers["Strict-Transport-Security"]).toBeDefined();
    });

    it("sem HSTS fora de produção", () => {
        const headers: Record<string, string> = {};
        securityHeaders()({} as never, { setHeader: (k: string, v: string) => (headers[k] = v) } as never, () => {});
        expect(headers["Strict-Transport-Security"]).toBeUndefined();
    });
});
