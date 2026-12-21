import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ musicNext: vi.fn(), runYtDlp: vi.fn() }));
vi.mock("./ytmusic", () => ({ musicNext: mocks.musicNext }));
vi.mock("./ytdlp", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./ytdlp")>()),
    runYtDlp: mocks.runYtDlp,
}));

import type { Video } from "../type/video.type";
import { listPlaylist, lookupMetadata } from "./youtube.adapter";

const OK = { code: 0, stderr: "", timedOut: false };
/** Alvos (URLs/buscas) de cada execução do yt-dlp, e as linhas que cada uma devolve. */
let runs: string[][];
let outputs: object[][];

beforeEach(() => {
    vi.clearAllMocks();
    runs = [];
    outputs = [];
    mocks.musicNext.mockResolvedValue(null);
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
        mocks.musicNext.mockResolvedValue({ videoId: id, title: "Song (Deluxe)", artist: "A & B", mainArtist: "A", album: "Alb" });
        expect((await lookup(id))[id]).toMatchObject({ author: "A", title: "Song", rawAlbum: "Alb", metadataSource: "youtube-music" });
        expect((await lookup(id))[id].rawAlbum).toBe("Alb");
        expect(mocks.musicNext).toHaveBeenCalledTimes(1);
        expect(runs).toEqual([]);
    });

    it("vídeo conhecido sem álbum: vai direto para a busca, sem extrair a página do vídeo", async () => {
        const id = newId();
        await list({ id, title: "Banda - Song", channel: "Canal" });
        mocks.musicNext.mockResolvedValue({ videoId: id, title: "Banda - Song", artist: "Canal", mainArtist: "Canal" });
        const query = 'Banda Song "Provided to YouTube"';
        outputs.push([{ id: newId(), playlist: query, artists: ["Banda"], track: "Song", album: "Alb" }]);
        expect((await lookup(id))[id]).toMatchObject({ id, rawAlbum: "Alb", metadataSource: "youtube-music" });
        expect(runs).toEqual([[`ytsearch1:${query}`]]);
    });

    it("YouTube Music fora do ar: para de tentar e usa o yt-dlp", async () => {
        const ids = Array.from({ length: 12 }, newId);
        await list(...ids.map((id) => ({ id, title: "A - Song", channel: "Canal" })));
        outputs.push(ids.map((id) => ({ id, artists: ["A"], track: "Song", album: "Alb" })));
        const out = await lookup(...ids);
        expect(Object.keys(out)).toHaveLength(12);
        expect(mocks.musicNext.mock.calls.length).toBeLessThan(12);
        expect(runs).toHaveLength(1);
    });

    it("ignora IDs que não foram listados", async () => {
        expect(await lookup(newId())).toEqual({});
        expect(mocks.musicNext).not.toHaveBeenCalled();
    });
});
