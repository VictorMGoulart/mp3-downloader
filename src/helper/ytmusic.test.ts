import { describe, expect, it } from "vitest";
import { ProxyAgent } from "undici";
import { parseNextResponse, parseSearchResponse, proxyAgentFor } from "./ytmusic";

const albumRun = (text: string) => ({
    text,
    navigationEndpoint: {
        browseEndpoint: {
            browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_ALBUM" } },
        },
    },
});

const response = (renderer: object) => ({
    contents: { singleColumnMusicWatchNextResultsRenderer: { tabbedRenderer: { content: { playlistPanelRenderer: { contents: [{ playlistPanelVideoRenderer: renderer }] } } } } },
});

describe("parseNextResponse", () => {
    it("extrai o vídeo substituto com título, artista e álbum", () => {
        const json = response({
            videoId: "Smmua48ORw4",
            title: { runs: [{ text: "Where Are We Now?" }] },
            longBylineText: { runs: [{ text: "American Football" }, { text: " • " }, albumRun("American Football (LP2)"), { text: " • " }, { text: "2016" }] },
        });
        expect(parseNextResponse(json)).toEqual({
            videoId: "Smmua48ORw4",
            title: "Where Are We Now?",
            artist: "American Football",
            artists: ["American Football"],
            album: "American Football (LP2)",
        });
    });

    it("separa o artista principal dos demais", () => {
        const json = response({
            videoId: "Smmua48ORw4",
            title: { runs: [{ text: "T" }] },
            longBylineText: { runs: [{ text: "Simon & Garfunkel" }, { text: " & " }, { text: "B" }, { text: " • " }, albumRun("Alb")] },
        });
        expect(parseNextResponse(json)).toMatchObject({ artist: "Simon & Garfunkel & B", artists: ["Simon & Garfunkel"] });
    });

    it("sem link de álbum, não inventa álbum (vídeo comum: canal • views)", () => {
        const json = response({
            videoId: "dQw4w9WgXcQ",
            title: { runs: [{ text: "Never Gonna Give You Up" }] },
            longBylineText: { runs: [{ text: "Rick Astley" }, { text: " • " }, { text: "1.6B views" }] },
        });
        expect(parseNextResponse(json)?.album).toBeUndefined();
    });

    it("usa o watchEndpoint quando não há videoId direto", () => {
        const json = response({
            navigationEndpoint: { watchEndpoint: { videoId: "Smmua48ORw4" } },
            title: { runs: [{ text: "T" }] },
            longBylineText: { runs: [{ text: "A" }] },
        });
        expect(parseNextResponse(json)?.videoId).toBe("Smmua48ORw4");
    });

    it("retorna null para respostas sem faixa ou com ID inválido", () => {
        expect(parseNextResponse({})).toBeNull();
        expect(parseNextResponse(null)).toBeNull();
        expect(parseNextResponse(response({ videoId: "x", title: { runs: [{ text: "T" }] }, longBylineText: { runs: [{ text: "A" }] } }))).toBeNull();
        expect(parseNextResponse(response({ videoId: "Smmua48ORw4", title: { runs: [] }, longBylineText: { runs: [] } }))).toBeNull();
    });
});

describe("parseSearchResponse", () => {
    const run = (text: string, page?: string) => ({
        text,
        ...(page && {
            navigationEndpoint: {
                browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: `MUSIC_PAGE_TYPE_${page}` } } },
            },
        }),
    });
    const song = (videoId: string, details: object[]) => ({
        musicResponsiveListItemRenderer: {
            playlistItemData: { videoId },
            flexColumns: [[{ text: "Song" }], details, [{ text: "1M plays" }]].map((runs) => ({
                musicResponsiveListItemFlexColumnRenderer: { text: { runs } },
            })),
        },
    });
    const sep = { text: " • " };

    it("extrai artistas, álbum e duração", () => {
        const json = { contents: [{ musicShelfRenderer: { contents: [
            song("Smmua48ORw4", [run("A", "ARTIST"), { text: " & " }, run("B", "ARTIST"), sep, run("Alb", "ALBUM"), sep, run("3:45")]),
            song("dQw4w9WgXcQ", [run("Sem Página"), sep, run("Alb 2", "ALBUM"), sep, run("1:02:03")]),
        ] } }] };
        expect(parseSearchResponse(json)).toEqual([
            { videoId: "Smmua48ORw4", title: "Song", artist: "A, B", artists: ["A", "B"], album: "Alb", durationSeconds: 225 },
            { videoId: "dQw4w9WgXcQ", title: "Song", artist: "Sem Página", artists: ["Sem Página"], album: "Alb 2", durationSeconds: 3723 },
        ]);
    });

    it("ignora itens sem álbum ou com ID inválido, e respostas vazias", () => {
        expect(parseSearchResponse({ a: [song("dQw4w9WgXcQ", [run("A", "ARTIST")]), song("x", [run("A", "ARTIST"), run("Alb", "ALBUM")])] })).toEqual([]);
        expect(parseSearchResponse(null)).toEqual([]);
    });
});

describe("proxyAgentFor", () => {
    it("sem proxy configurado, a consulta sai direto", () => {
        expect(proxyAgentFor(undefined)).toBeNull();
        expect(proxyAgentFor("")).toBeNull();
    });

    it("usa o proxy HTTP(S) do yt-dlp", () => {
        expect(proxyAgentFor("http://user:pass@proxy.example:8080")).toBeInstanceOf(ProxyAgent);
        expect(proxyAgentFor("https://proxy.example:8443")).toBeInstanceOf(ProxyAgent);
    });

    it("ignora proxy SOCKS (não suportado nesta consulta)", () => {
        expect(proxyAgentFor("socks5://proxy.example:1080")).toBeNull();
    });

    it("reaproveita o agente de cada URL (um por sessão sticky)", () => {
        const a = proxyAgentFor("http://u-session-1:p@gw:1");
        expect(proxyAgentFor("http://u-session-1:p@gw:1")).toBe(a);
        expect(proxyAgentFor("http://u-session-2:p@gw:1")).not.toBe(a);
    });
});
