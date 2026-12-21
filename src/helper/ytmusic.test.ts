import { describe, expect, it } from "vitest";
import { ProxyAgent } from "undici";
import { parseNextResponse, proxyAgentFor } from "./ytmusic";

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
            mainArtist: "American Football",
            album: "American Football (LP2)",
        });
    });

    it("separa o artista principal dos demais", () => {
        const json = response({
            videoId: "Smmua48ORw4",
            title: { runs: [{ text: "T" }] },
            longBylineText: { runs: [{ text: "Simon & Garfunkel" }, { text: " & " }, { text: "B" }, { text: " • " }, albumRun("Alb")] },
        });
        expect(parseNextResponse(json)).toMatchObject({ artist: "Simon & Garfunkel & B", mainArtist: "Simon & Garfunkel" });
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
