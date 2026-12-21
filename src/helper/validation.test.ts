import { describe, expect, it } from "vitest";
import {
    ValidationError,
    cleanText,
    parseDownloadRequest,
    parseDurationText,
    parseYoutubeUrl,
    safeFilename,
    truncateUtf8,
    parseMetadataRequest,
} from "./validation";

describe("parseYoutubeUrl", () => {
    it.each([
        "https://www.youtube.com/playlist?list=PL123",
        "https://youtube.com/playlist?list=PL123",
        "https://music.youtube.com/playlist?list=OLAK5uy_x",
        "https://m.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1",
        "https://youtu.be/dQw4w9WgXcQ",
        "http://www.youtube.com/playlist?list=PL123",
    ])("aceita %s", (url) => {
        expect(parseYoutubeUrl(url)).toMatch(/^https:\/\//);
    });

    it.each([
        ["", /obrigatória/],
        [undefined, /obrigatória/],
        [42, /obrigatória/],
        ["--exec rm -rf /", /inválida/],
        ["-o /etc/passwd", /inválida/],
        ["file:///etc/passwd", /inválida/],
        ["ytsearch:abc", /inválida|YouTube/],
        ["https://evil.com/playlist?list=1", /YouTube/],
        ["https://youtube.com.evil.com/x", /YouTube/],
        ["https://" + "a".repeat(3000), /longa/],
    ])("rejeita %j", (url, msg) => {
        expect(() => parseYoutubeUrl(url)).toThrow(ValidationError);
        expect(() => parseYoutubeUrl(url)).toThrow(msg);
    });
});

describe("cleanText", () => {
    it("remove controles, normaliza espaços e limita tamanho", () => {
        expect(cleanText("  a\n\tb\u0000c  ")).toBe("a b c");
        expect(cleanText("x".repeat(500), 10)).toHaveLength(10);
        expect(cleanText(null)).toBe("");
    });
});

describe("safeFilename", () => {
    it("remove caracteres proibidos e separadores de caminho", () => {
        expect(safeFilename('AC/DC - Back: In "Black"?', "f")).toBe("ACDC - Back In Black");
        expect(safeFilename("../../etc/passwd", "f")).toBe("etcpasswd");
    });

    it("usa fallback para vazio ou nomes reservados", () => {
        expect(safeFilename("...", "fallback")).toBe("fallback");
        expect(safeFilename("CON", "fallback")).toBe("fallback");
    });
});

describe("parseDownloadRequest", () => {
    const id = "dQw4w9WgXcQ";

    it("reconstrói a URL a partir do ID e ignora a URL do cliente", () => {
        const { items } = parseDownloadRequest(
            { videos: [{ id, url: "--exec evil", title: " T ", author: "A", rawAlbum: "Alb" }] },
            10
        );
        expect(items).toEqual([{ id, url: `https://www.youtube.com/watch?v=${id}`, title: "T", author: "A", album: "Alb" }]);
    });

    it("limite 0 aceita qualquer quantidade", () => {
        const many = Array.from({ length: 2000 }, (_, i) => ({ id: `id${String(i).padStart(9, "0")}` }));
        expect(parseDownloadRequest({ videos: many }, 0).items).toHaveLength(2000);
        expect(parseDownloadRequest({ videos: many }).items).toHaveLength(2000);
    });

    it("preenche padrões e remove duplicados", () => {
        const { items } = parseDownloadRequest({ videos: [{ id }, { id }] }, 10);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ title: "Unknown Title", author: "Unknown Artist", album: undefined });
    });

    it("sanitiza o nome do ZIP", () => {
        expect(parseDownloadRequest({ videos: [{ id }], zipName: "../Minha/Mix" }, 10).zipName).toBe("MinhaMix.zip");
        expect(parseDownloadRequest({ videos: [{ id }] }, 10).zipName).toBe("playlist.zip");
    });

    it.each([
        [{}, /Nenhuma/],
        [{ videos: [] }, /Nenhuma/],
        [{ videos: [{ id: "curto" }] }, /ID/],
        [{ videos: [{ id: "--exec=abcde" }] }, /ID/],
        [{ videos: Array.from({ length: 3 }, () => ({ id })) }, /Máximo de 2/],
    ])("rejeita %j", (body, msg) => {
        expect(() => parseDownloadRequest(body, 2)).toThrow(msg);
    });
});

describe("truncateUtf8", () => {
    it("corta em bytes sem partir caracteres", () => {
        expect(truncateUtf8("abc", 10)).toBe("abc");
        expect(truncateUtf8("日本語", 7)).toBe("日本"); // 3 bytes cada
        expect(truncateUtf8("a😀b", 4)).toBe("a"); // emoji = 4 bytes (par substituto)
        expect(truncateUtf8("a😀b", 5)).toBe("a😀");
    });
});

describe("safeFilename em bytes", () => {
    it("limita nomes multibyte a 180 bytes", () => {
        const name = safeFilename("音".repeat(150), "f");
        expect(Buffer.byteLength(name)).toBeLessThanOrEqual(180);
        expect(name).toBe("音".repeat(60));
        expect(name.includes("\uFFFD")).toBe(false);
    });

    it("não termina em ponto/espaço depois do corte", () => {
        const name = safeFilename("a".repeat(179) + " b", "f", 300);
        expect(name).toBe("a".repeat(179));
    });
});

describe("parseDurationText", () => {
    it("converte m:ss e h:mm:ss", () => {
        expect(parseDurationText("3:45")).toBe(225);
        expect(parseDurationText("1:02:03")).toBe(3723);
        expect(parseDurationText(90)).toBe(90);
    });
    it("ignora desconhecido", () => {
        expect(parseDurationText("--:--")).toBeUndefined();
        expect(parseDurationText("abc")).toBeUndefined();
        expect(parseDurationText(undefined)).toBeUndefined();
    });
    it("vai para o item do download", () => {
        const { items } = parseDownloadRequest({ videos: [{ id: "dQw4w9WgXcQ", title: "T", author: "A", duration: "25:00" }] });
        expect(items[0].durationSeconds).toBe(1500);
    });
});

describe("parseMetadataRequest", () => {
    it("aceita IDs válidos sem repetir e recusa o resto", () => {
        expect(parseMetadataRequest({ ids: ["dQw4w9WgXcQ", "dQw4w9WgXcQ"] })).toEqual(["dQw4w9WgXcQ"]);
        for (const body of [undefined, {}, { ids: [] }, { ids: ["--exec"] }, { ids: Array(26).fill("dQw4w9WgXcQ") }]) {
            expect(() => parseMetadataRequest(body)).toThrow(ValidationError);
        }
    });
});
