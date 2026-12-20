import { describe, expect, it } from "vitest";
import { plural, pluralWord } from "./plural";

describe("plural", () => {
    it("usa as regras do pt-BR", () => {
        expect(plural(1, "faixa", "faixas")).toBe("1 faixa");
        expect(plural(0, "faixa", "faixas")).toBe("0 faixas");
        expect(plural(2, "faixa", "faixas")).toBe("2 faixas");
        expect(plural(1200, "faixa", "faixas")).toBe("1.200 faixas");
        expect(pluralWord(1, { one: "falhou", other: "falharam" })).toBe("falhou");
        expect(pluralWord(3, { one: "falhou", other: "falharam" })).toBe("falharam");
    });
});
