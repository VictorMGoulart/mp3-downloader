import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { HistoryDrawer } from "./HistoryDrawer";

function Harness() {
    const [open, setOpen] = useState(false);
    return (
        <>
            <button onClick={() => setOpen(true)}>Abrir</button>
            <HistoryDrawer
                open={open}
                history={{ a: { id: "a", title: "Song", author: "Band", downloadedAt: new Date().toISOString() } }}
                onClose={() => setOpen(false)}
                onRemove={() => {}}
                onClear={() => {}}
            />
        </>
    );
}

describe("HistoryDrawer", () => {
    it("é um diálogo modal: foco entra, Tab fica preso, Esc fecha e o foco volta", async () => {
        const user = userEvent.setup();
        render(<Harness />);
        const opener = screen.getByRole("button", { name: "Abrir" });
        await user.click(opener);
        const dialog = screen.getByRole("dialog", { name: "Histórico" });
        expect(dialog).toHaveAttribute("aria-modal", "true");
        expect(screen.getByRole("button", { name: "Fechar histórico" })).toHaveFocus();

        // Shift+Tab no primeiro elemento vai para o último (não sai do diálogo)
        await user.tab({ shift: true });
        expect(dialog).toContainElement(document.activeElement as HTMLElement);
        await user.tab();
        expect(screen.getByRole("button", { name: "Fechar histórico" })).toHaveFocus();

        await user.keyboard("{Escape}");
        expect(opener).toHaveFocus();
    });

    it("abas com tabpanel e navegação por setas", async () => {
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(screen.getByRole("button", { name: "Abrir" }));
        const baixadas = screen.getByRole("tab", { name: /Baixadas/ });
        const artistas = screen.getByRole("tab", { name: /Artistas renomeados/ });
        expect(baixadas).toHaveAttribute("aria-selected", "true");
        expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", baixadas.id);
        baixadas.focus();
        await user.keyboard("{ArrowRight}");
        expect(artistas).toHaveFocus();
        expect(artistas).toHaveAttribute("aria-selected", "true");
        expect(baixadas).toHaveAttribute("tabindex", "-1");
    });
});
