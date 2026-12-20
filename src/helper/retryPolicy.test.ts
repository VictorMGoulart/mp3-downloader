import { describe, expect, it } from "vitest";
import { type RetryState, nextRetryStep } from "./retryPolicy";

const state = (s: Partial<RetryState> = {}): RetryState => ({
    attempt: 1,
    maxAttempts: 3,
    swaps: 0,
    maxSwaps: 3,
    canSwap: true,
    forbiddenRetried: false,
    clientRetried: new Set(),
    ...s,
});
const noJitter = () => 0;
const step = (kind: any, s: Partial<RetryState> = {}, retryable = true) => nextRetryStep({ kind, retryable }, state(s), noJitter);

describe("nextRetryStep", () => {
    it("bloqueio anti-bot e erro de proxy trocam de proxy", () => {
        expect(step("bot")).toEqual({ action: "swap", delayMs: 0 });
        expect(step("proxy")).toEqual({ action: "swap", delayMs: 0 });
    });

    it("sem outro proxy, ou trocas esgotadas, desiste", () => {
        expect(step("bot", { canSwap: false })).toEqual({ action: "fail" });
        expect(step("proxy", { swaps: 3 })).toEqual({ action: "fail" });
    });

    it("429 espera 5–15 s e troca", () => {
        expect(step("ratelimited")).toEqual({ action: "swap", delayMs: 5000 });
        expect(nextRetryStep({ kind: "ratelimited", retryable: true }, state(), () => 1)).toEqual({ action: "swap", delayMs: 15000 });
        expect(step("ratelimited", { canSwap: false })).toEqual({ action: "fail" });
    });

    it("403: primeiro repete no mesmo proxy, depois troca", () => {
        expect(step("forbidden")).toEqual({ action: "same", delayMs: 2000 });
        expect(step("forbidden", { forbiddenRetried: true, attempt: 2 })).toEqual({ action: "swap", delayMs: 0 });
        expect(step("forbidden", { forbiddenRetried: true, attempt: 2, canSwap: false })).toEqual({ action: "same", delayMs: 4000 });
        expect(step("forbidden", { forbiddenRetried: true, attempt: 3, canSwap: false })).toEqual({ action: "fail" });
    });

    it("PO token: uma vez com android_vr", () => {
        expect(step("pot")).toEqual({ action: "client", playerClient: "android_vr", delayMs: 0 });
        expect(step("pot", { clientRetried: new Set(["pot"]) })).toEqual({ action: "same", delayMs: 2000 });
    });

    it("extrator: uma vez com o cliente padrão, sem trocar de proxy", () => {
        expect(step("extractor")).toEqual({ action: "client", playerClient: "default", delayMs: 0 });
        expect(step("extractor", { clientRetried: new Set(["extractor"]) })).toEqual({ action: "fail" });
    });

    it("rede: backoff 2/4/8 s no mesmo proxy até acabar as tentativas", () => {
        expect(step("network", { attempt: 1, maxAttempts: 4 })).toEqual({ action: "same", delayMs: 2000 });
        expect(step("network", { attempt: 2, maxAttempts: 4 })).toEqual({ action: "same", delayMs: 4000 });
        expect(step("network", { attempt: 3, maxAttempts: 4 })).toEqual({ action: "same", delayMs: 8000 });
        expect(step("network", { attempt: 4, maxAttempts: 4 })).toEqual({ action: "fail" });
    });

    it("idade, indisponível e erros desconhecidos não repetíveis desistem", () => {
        expect(step("age")).toEqual({ action: "fail" });
        expect(step("unavailable")).toEqual({ action: "fail" });
        expect(step("unknown", {}, false)).toEqual({ action: "fail" });
        expect(step("unknown", {}, true)).toEqual({ action: "same", delayMs: 2000 });
    });
});
