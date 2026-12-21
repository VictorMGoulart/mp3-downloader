import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ musicNext: vi.fn(), musicSearch: vi.fn(), runYtDlp: vi.fn() }));
vi.mock("./ytmusic", () => ({ musicNext: mocks.musicNext, musicSearch: mocks.musicSearch }));
vi.mock("./ytdlp", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./ytdlp")>()),
    runYtDlp: mocks.runYtDlp,
}));

import type { Video } from "../type/video.type";
import { isUsableResolution, listPlaylist, lookupMetadata } from "./youtube.adapter";

const OK = { code: 0, stderr: "", timedOut: false };
/** Alvos (URLs/buscas) de cada execução do yt-dlp, e as linhas que cada uma devolve. */
let runs: string[][];
let outputs: object[][];

beforeEach(() => {
    vi.clearAllMocks();
    runs = [];
    outputs = [];
    mocks.musicNext.mockResolvedValue(null);
    mocks.musicSearch.mockResolvedValue([]);
    mocks.runYtDlp.mockImplementation(async (args: string[], opts: { onStdoutLine?: (l: string) => void }) => {
        runs.push(args.slice(args.indexOf("--") + 1));
        for (const item of outputs.shift() ?? []) opts.onStdoutLine?.(JSON.stringify(item));
        return OK;
    });
});

let n = 0;
/** ID novo a cada chamada: o cache de metadados é compartilhado entre os testes. */
const newId = () => `vid${String(n++).padStart(8, "0")}`;
const list = async (...items: object[]) => {
    outputs.push(items);
    const videos = await listPlaylist("https://www.youtube.com/playlist?list=x");
    runs = [];
    return videos;
};
const lookup = async (...ids: string[]) => {
    const out: Record<string, Video> = {};
    await lookupMetadata(ids, (id, v) => (out[id] = v));
    return out;
};

describe("listPlaylist", () => {
    it("entrega os dados da listagem como 'basic', sem consultar as faixas", async () => {
        const [v] = await list({ id: newId(), title: "Banda - Música (Official Video)", channel: "Canal" });
        expect(v).toMatchObject({ author: "Banda", title: "Música", metadataSource: "basic" });
        expect(mocks.musicNext).not.toHaveBeenCalled();
        expect(mocks.runYtDlp).toHaveBeenCalledTimes(1);
    });

    it("álbum oficial já vem completo da listagem", async () => {
        const album = { playlist_id: "OLAK5uy_x", playlist_title: "Album - Disco" };
        const [full, various] = await list(
            { id: newId(), title: "Song - 2011 Remaster", channel: "Banda - Topic", ...album },
            { id: newId(), title: "Song", channel: "Various Artists - Topic", ...album }
        );
        expect(full).toMatchObject({ author: "Banda", title: "Song", rawAlbum: "Disco", metadataSource: "youtube-music" });
        expect(various.metadataSource).toBe("basic");
    });
});

describe("lookupMetadata", () => {
    it("faixa oficial: uma consulta leve, sem yt-dlp; na segunda vez vem do cache", async () => {
        const id = newId();
        await list({ id, title: "Song (Deluxe)", channel: "A" });
        mocks.musicNext.mockResolvedValue({ videoId: id, title: "Song (Deluxe)", artist: "A & B", artists: ["A", "B"], album: "Alb" });
        expect((await lookup(id))[id]).toMatchObject({ author: "A", title: "Song", rawAlbum: "Alb", metadataSource: "youtube-music" });
        expect((await lookup(id))[id].rawAlbum).toBe("Alb");
        expect(mocks.musicNext).toHaveBeenCalledTimes(1);
        expect(runs).toEqual([]);
    });

    const official = (videoId: string) => ({ videoId, title: "Song", artist: "Banda", artists: ["Banda"], album: "Alb", durationSeconds: 225 });

    it("clipe: acha a versão oficial pela busca leve e troca o áudio", async () => {
        const id = newId();
        const studio = newId();
        await list({ id, title: "Banda - Song (Official Video)", channel: "Canal" });
        mocks.musicNext.mockResolvedValue({ videoId: id, title: "Banda - Song", artist: "Canal", artists: ["Canal"] });
        mocks.musicSearch.mockResolvedValue([{ ...official(newId()), title: "Outra" }, official(studio)]);
        expect((await lookup(id))[id]).toMatchObject({ id: studio, originalId: id, rawAlbum: "Alb", duration: "3:45", metadataSource: "youtube-music" });
        expect(mocks.musicSearch).toHaveBeenCalledWith("Banda Song", undefined);
        expect(runs).toEqual([]);
    });

    it("não encontrada: fica 'title', a listagem usa o cache e um novo pedido busca de novo", async () => {
        const id = newId();
        const item = { id, title: "Banda - Song", channel: "Canal" };
        await list(item);
        expect((await lookup(id))[id]).toMatchObject({ author: "Banda", title: "Song", metadataSource: "title" });
        expect((await list(item))[0].metadataSource).toBe("title");
        mocks.musicSearch.mockResolvedValue([official(newId())]);
        expect((await lookup(id))[id]).toMatchObject({ id, rawAlbum: "Alb", metadataSource: "youtube-music" });
    });

    it("YouTube Music fora do ar: desiste logo, sem yt-dlp e sem guardar em cache", async () => {
        const items = Array.from({ length: 20 }, () => ({ id: newId(), title: "Banda - Song", channel: "Canal" }));
        await list(...items);
        mocks.musicSearch.mockResolvedValue(null);
        const out = await lookup(...items.map((i) => i.id));
        expect(Object.values(out).map((v) => v.metadataSource)).toEqual(Array(20).fill("title"));
        expect(mocks.musicSearch.mock.calls.length).toBeLessThan(10);
        expect(runs).toEqual([]);
        expect((await list(...items))[0].metadataSource).toBe("basic");
    });

    it("ignora IDs que não foram listados", async () => {
        expect(await lookup(newId())).toEqual({});
        expect(mocks.musicNext).not.toHaveBeenCalled();
    });
});

describe("isUsableResolution", () => {
    it("aproveita dados oficiais antigos e descarta 'pending' e 'não encontrado' de versões anteriores", () => {
        expect(isUsableResolution({ metadataSource: "youtube-music" })).toBe(true);
        expect(isUsableResolution({ metadataSource: "pending" })).toBe(false);
        expect(isUsableResolution({ metadataSource: "title" })).toBe(false);
        expect(isUsableResolution({ metadataSource: "title", lookup: 2 })).toBe(true);
    });
});
