import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UrlBar } from "./UrlBar";

function stubClipboard(readText?: () => Promise<string>) {
    Object.defineProperty(navigator, "clipboard", { value: readText ? { readText } : undefined, configurable: true });
}

afterEach(() => stubClipboard(undefined));

describe("UrlBar", () => {
    it("esconde o Colar sem suporte a leitura da área de transferência", () => {
        stubClipboard(undefined);
        render(<UrlBar compact={false} loading={false} onSubmit={vi.fn()} />);
        expect(screen.queryByRole("button", { name: "Colar" })).not.toBeInTheDocument();
    });

    it("colar um link válido pelo botão já busca", async () => {
        stubClipboard(() => Promise.resolve(" https://music.youtube.com/playlist?list=abc "));
        const onSubmit = vi.fn();
        render(<UrlBar compact={false} loading={false} onSubmit={onSubmit} />);
        await userEvent.click(screen.getByRole("button", { name: "Colar" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("https://music.youtube.com/playlist?list=abc"));
    });

    it("avisa quando a permissão é negada", async () => {
        stubClipboard(() => Promise.reject(new Error("denied")));
        const onNotice = vi.fn();
        render(<UrlBar compact={false} loading={false} onSubmit={vi.fn()} onNotice={onNotice} />);
        await userEvent.click(screen.getByRole("button", { name: "Colar" }));
        await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("permissão"), "error"));
    });

    it("durante a busca: botão ocupado e Cancelar", async () => {
        const onCancel = vi.fn();
        render(<UrlBar compact loading onSubmit={vi.fn()} onCancel={onCancel} />);
        const search = screen.getByRole("button", { name: "Buscando…" });
        expect(search).toHaveAttribute("aria-busy", "true");
        await userEvent.click(screen.getByRole("button", { name: "Cancelar" }));
        expect(onCancel).toHaveBeenCalled();
    });

    it("mostra os links aceitos e preenche um exemplo", async () => {
        render(<UrlBar compact={false} loading={false} onSubmit={vi.fn()} />);
        expect(screen.getByText(/YouTube Music/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Usar um exemplo" }));
        expect(screen.getByRole("textbox")).toHaveValue("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    });
});
