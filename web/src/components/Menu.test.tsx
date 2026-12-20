import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Menu } from "./Menu";

const items = () => [
    { label: "Um", onSelect: vi.fn() },
    { label: "Dois", onSelect: vi.fn(), disabled: true },
    { label: "Três", onSelect: vi.fn() },
];

describe("Menu", () => {
    it("foca o primeiro item, navega com setas/Home/End e pula desabilitados", async () => {
        const user = userEvent.setup();
        render(<Menu items={items()} />);
        await user.click(screen.getByRole("button", { name: "Mais ações" }));
        expect(screen.getByRole("menuitem", { name: "Um" })).toHaveFocus();
        await user.keyboard("{ArrowDown}");
        expect(screen.getByRole("menuitem", { name: "Três" })).toHaveFocus();
        await user.keyboard("{ArrowDown}");
        expect(screen.getByRole("menuitem", { name: "Um" })).toHaveFocus();
        await user.keyboard("{End}");
        expect(screen.getByRole("menuitem", { name: "Três" })).toHaveFocus();
        await user.keyboard("{Home}");
        expect(screen.getByRole("menuitem", { name: "Um" })).toHaveFocus();
        await user.keyboard("{ArrowUp}");
        expect(screen.getByRole("menuitem", { name: "Três" })).toHaveFocus();
    });

    it("Esc fecha e devolve o foco ao botão", async () => {
        const user = userEvent.setup();
        render(<Menu items={items()} />);
        const trigger = screen.getByRole("button", { name: "Mais ações" });
        await user.click(trigger);
        await user.keyboard("{Escape}");
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
        expect(trigger).toHaveAttribute("aria-expanded", "false");
    });
});
