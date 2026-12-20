import { describe, expect, it } from "vitest";
import { ApiError } from "../api";
import { formatWait, isRetryable, parseRetryAfter, toUiError, uiErrorText, UI_TEXT } from "./errors";

describe("parseRetryAfter", () => {
    it("aceita segundos e data HTTP", () => {
        expect(parseRetryAfter("30")).toBe(30);
        expect(parseRetryAfter(null)).toBeUndefined();
        expect(parseRetryAfter("lixo")).toBeUndefined();
        const now = Date.parse("2026-01-01T00:00:00Z");
        expect(parseRetryAfter("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60);
    });
});

describe("toUiError", () => {
    it("503 comum = ocupado, com Retry-After", () => {
        const e = toUiError(new ApiError("Servidor ocupado com outros downloads.", 503, 30));
        expect(e).toMatchObject({ kind: "busy", retryAfter: 30 });
        expect(isRetryable(e)).toBe(true);
        expect(uiErrorText(e)).toContain("30 s");
    });

    it("503 de disco cheio tem mensagem própria, do lado do servidor", () => {
        const e = toUiError(new ApiError("Servidor sem espaço em disco no momento.", 503, 300));
        expect(e.kind).toBe("diskFull");
        expect(e.message).toBe(UI_TEXT.diskFull);
    });

    it("429 = limite de requisições", () => {
        expect(toUiError(new ApiError("Muitas requisições", 429, 120))).toMatchObject({ kind: "rateLimit", retryAfter: 120 });
    });

    it("status 0 = sem conexão; 400 mantém a mensagem do servidor", () => {
        expect(toUiError(new ApiError("x", 0)).kind).toBe("network");
        expect(toUiError(new ApiError("URL inválida.", 400))).toMatchObject({ kind: "invalid", message: "URL inválida." });
    });

    it("formata a espera", () => {
        expect(formatWait(30)).toBe("30 s");
        expect(formatWait(90)).toBe("2 min");
    });
});
