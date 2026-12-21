import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadProgressEvent } from "./types";
import { makeVideo } from "./test/fixtures";

const api = vi.hoisted(() => ({
    handlers: null as null | { onEvent: (e: DownloadProgressEvent) => void; onConnectionError?: (closed: boolean) => void },
    subscribeProgress: vi.fn(),
    startDownload: vi.fn(),
    streamPlaylist: vi.fn(),
    fetchMetadata: vi.fn(),
    discardDownload: vi.fn(),
    isZipAvailable: vi.fn(),
    triggerBrowserDownload: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
    const real = await importOriginal<typeof import("./api")>();
    return {
        ...real,
        subscribeProgress: api.subscribeProgress,
        startDownload: api.startDownload,
        streamPlaylist: api.streamPlaylist,
        fetchMetadata: api.fetchMetadata,
        discardDownload: api.discardDownload,
        isZipAvailable: api.isZipAvailable,
        triggerBrowserDownload: api.triggerBrowserDownload,
    };
});

import { App } from "./App";
import { ApiError } from "./api";
import { JOB_KEY } from "./lib/jobSession";

const videos = [makeVideo("a", { title: "Alpha" }), makeVideo("b", { title: "Beta" }), makeVideo("c", { title: "Gamma" })];

beforeEach(() => {
    sessionStorage.clear();
    api.subscribeProgress.mockImplementation((_id: string, h: typeof api.handlers) => {
        api.handlers = h;
        return vi.fn();
    });
    api.streamPlaylist.mockImplementation(async (_url: string, h: { onList: (v: typeof videos, p: number, t?: string) => void }) => {
        h.onList(videos, 0, "Minha Mix");
    });
    api.startDownload.mockResolvedValue("job-1");
});

afterEach(() => {
    vi.clearAllMocks();
    api.handlers = null;
    document.title = "";
});

async function loadList(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByRole("textbox", { name: /link/i }), "https://www.youtube.com/playlist?list=x");
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    await screen.findByRole("heading", { name: "Minha Mix" });
}

const emit = (e: Partial<DownloadProgressEvent>) => act(() => api.handlers!.onEvent({ jobId: "job-1", status: "downloading", ...e }));

describe("App", () => {
    it("sempre tem um h1", () => {
        render(<App />);
        expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("MP3 Downloader");
    });

    it("usa o título da playlist como nome do ZIP e retoma a partir da sessionStorage", async () => {
        const user = userEvent.setup();
        render(<App />);
        await loadList(user);
        await user.click(screen.getByRole("button", { name: /^baixar$/i }));
        expect(api.startDownload).toHaveBeenCalledWith(expect.any(Array), "Minha Mix");
        await waitFor(() => expect(sessionStorage.getItem(JOB_KEY)).toContain("job-1"));
    });

    it("pede confirmação para sair durante o download e não descarta o job no pagehide", async () => {
        const user = userEvent.setup();
        render(<App />);
        await loadList(user);
        await user.click(screen.getByRole("button", { name: /^baixar$/i }));
        await waitFor(() => expect(api.handlers).not.toBeNull());
        emit({ status: "downloading", currentIndex: 1, totalCount: 3, overallPercent: 45 });

        const ev = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
        window.dispatchEvent(new Event("pagehide"));
        expect(api.discardDownload).not.toHaveBeenCalled();
        expect(document.title).toBe("45% · Baixando — MP3 Downloader");
    });

    it("retoma o job salvo depois de recarregar", async () => {
        sessionStorage.setItem(JOB_KEY, JSON.stringify({ jobId: "job-9", videos, startedAt: 1 }));
        render(<App />);
        expect(api.subscribeProgress).toHaveBeenCalledWith("job-9", expect.anything());
        act(() => api.handlers!.onEvent({ jobId: "job-9", status: "queued", queuePosition: 2, totalCount: 3 }));
        expect(screen.getByText(/posição 2 · aguardando/)).toBeInTheDocument();
        expect(screen.getByText("Na fila, posição 2")).toHaveClass("sr-only");
    });

    it("job retomado que não existe mais some sem erro", async () => {
        sessionStorage.setItem(JOB_KEY, JSON.stringify({ jobId: "job-9", videos, startedAt: 1 }));
        render(<App />);
        act(() => api.handlers!.onConnectionError?.(true));
        expect(screen.queryByLabelText("Progresso do download")).not.toBeInTheDocument();
        expect(sessionStorage.getItem(JOB_KEY)).toBeNull();
    });

    it("servidor ocupado mantém a seleção e permite tentar de novo", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        api.startDownload.mockRejectedValueOnce(new ApiError("Servidor ocupado com outros downloads.", 503, 2));
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        render(<App />);
        await loadList(user);
        await user.click(screen.getByRole("button", { name: /^baixar$/i }));
        expect(await screen.findByText("Servidor ocupado")).toBeInTheDocument();
        act(() => vi.advanceTimersByTime(2500));
        await user.click(await screen.findByRole("button", { name: "Tentar de novo" }));
        expect(api.startDownload).toHaveBeenCalledTimes(2);
        expect(api.startDownload.mock.calls[1][0]).toHaveLength(3);
        vi.useRealTimers();
    });

    it("falha parcial: marca as faixas e tenta de novo só as que falharam", async () => {
        const user = userEvent.setup();
        render(<App />);
        await loadList(user);
        await user.click(screen.getByRole("button", { name: /^baixar$/i }));
        await waitFor(() => expect(api.handlers).not.toBeNull());
        emit({ status: "completed", totalCount: 3, currentIndex: 3, failedIds: ["b"], downloadUrl: "/api/download/job-1/zip" });

        expect(screen.getByText("Concluído com falhas")).toBeInTheDocument();
        expect(screen.getByText("2 de 3 baixadas · 1 falhou")).toBeInTheDocument();
        expect(screen.getByText("falhou")).toBeInTheDocument();
        expect(api.triggerBrowserDownload).toHaveBeenCalledWith("/api/download/job-1/zip");

        await user.click(screen.getByRole("button", { name: "Tentar de novo a que falhou" }));
        expect(api.startDownload).toHaveBeenLastCalledWith([expect.objectContaining({ id: "b" })], "Minha Mix");
    });

    describe("busca detalhada", () => {
        type Lookup = { ids: string[]; onTrack: (id: string, v: ReturnType<typeof makeVideo>) => void; signal: AbortSignal; end: () => void };
        let lookups: Lookup[];
        const many = Array.from({ length: 45 }, (_, i) => makeVideo(`v${i}`, { metadataSource: "basic" }));
        const listWith = (list: typeof videos) =>
            api.streamPlaylist.mockImplementation(async (_url: string, h: { onList: (v: typeof videos, p: number, t?: string) => void }) => {
                h.onList(list, 0, "Minha Mix");
            });
        const resolve = (l: Lookup) =>
            act(async () => {
                for (const id of l.ids) l.onTrack(id, makeVideo(id, { metadataSource: "youtube-music" }));
                l.end();
            });
        const button = () => screen.getByRole("button", { name: /^(baixar|aguardando metadados…)$/i });

        beforeEach(() => {
            lookups = [];
            api.fetchMetadata.mockImplementation(
                (ids: string[], onTrack: Lookup["onTrack"], signal: AbortSignal) =>
                    new Promise<void>((end) => {
                        signal.addEventListener("abort", () => end());
                        lookups.push({ ids, onTrack, signal, end });
                    })
            );
        });

        it("só busca as selecionadas incompletas; desmarcar a pendente libera o download e cancela a busca", async () => {
            listWith([makeVideo("a", { title: "Alpha", metadataSource: "youtube-music" }), makeVideo("b", { title: "Beta", metadataSource: "basic" })]);
            const user = userEvent.setup();
            render(<App />);
            await loadList(user);
            expect(button()).toBeDisabled();
            await waitFor(() => expect(lookups.map((l) => l.ids)).toEqual([["b"]]));

            await user.click(screen.getByRole("checkbox", { name: "Selecionar Beta" }));
            expect(button()).toBeEnabled();
            await waitFor(() => expect(lookups[0].signal.aborted).toBe(true));
            await user.click(button());
            expect(api.startDownload).toHaveBeenCalledWith([expect.objectContaining({ id: "a" })], "Minha Mix");
        });

        it("divide em lotes e pede todos, mesmo quando um lote inteiro é resolvido", async () => {
            listWith(many);
            const user = userEvent.setup();
            render(<App />);
            await loadList(user);
            await waitFor(() => expect(lookups).toHaveLength(2));
            await resolve(lookups[0]);
            await waitFor(() => expect(lookups).toHaveLength(3));
            expect(lookups.flatMap((l) => l.ids)).toEqual(many.map((v) => v.id));
            await resolve(lookups[1]);
            expect(button()).toBeDisabled();
            await resolve(lookups[2]);
            expect(button()).toBeEnabled();
        });

        it("se a busca falhar, libera o download com os dados da listagem e não insiste", async () => {
            listWith([makeVideo("b", { title: "Beta", metadataSource: "basic" })]);
            api.fetchMetadata.mockRejectedValue(new ApiError("limite", 429));
            const user = userEvent.setup();
            render(<App />);
            await loadList(user);
            await waitFor(() => expect(button()).toBeEnabled());
            await new Promise((r) => setTimeout(r, 700));
            expect(api.fetchMetadata).toHaveBeenCalledTimes(1);
        });
    });

    it("cancelar descarta o job no servidor", async () => {
        const user = userEvent.setup();
        render(<App />);
        await loadList(user);
        await user.click(screen.getByRole("button", { name: /^baixar$/i }));
        await waitFor(() => expect(api.handlers).not.toBeNull());
        emit({ status: "downloading", totalCount: 3 });
        await user.click(screen.getByRole("button", { name: "Cancelar" }));
        expect(api.discardDownload).toHaveBeenCalledWith("job-1", false);
        expect(sessionStorage.getItem(JOB_KEY)).toBeNull();
    });
});
