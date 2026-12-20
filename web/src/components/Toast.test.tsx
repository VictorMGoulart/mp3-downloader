import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toasts, type ToastMsg } from "./Toast";

describe("Toasts", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const renderToasts = (toasts: ToastMsg[]) => {
        const onDismiss = vi.fn();
        render(<Toasts toasts={toasts} onDismiss={onDismiss} />);
        return onDismiss;
    };

    it("erros usam role=alert e ficam até serem fechados", () => {
        const onDismiss = renderToasts([{ id: 1, text: "Deu ruim", kind: "error" }]);
        expect(screen.getByRole("alert")).toHaveTextContent("Deu ruim");
        act(() => vi.advanceTimersByTime(60_000));
        expect(onDismiss).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Fechar aviso" }));
        expect(onDismiss).toHaveBeenCalledWith(1);
    });

    it("avisos somem sozinhos, mas o tempo pausa com o ponteiro em cima", () => {
        const onDismiss = renderToasts([{ id: 2, text: "Ok" }]);
        const toast = screen.getByRole("status");
        act(() => vi.advanceTimersByTime(3000));
        fireEvent.mouseEnter(toast);
        act(() => vi.advanceTimersByTime(20_000));
        expect(onDismiss).not.toHaveBeenCalled();
        fireEvent.mouseLeave(toast);
        act(() => vi.advanceTimersByTime(1900));
        expect(onDismiss).not.toHaveBeenCalled();
        act(() => vi.advanceTimersByTime(200));
        expect(onDismiss).toHaveBeenCalledWith(2);
    });

    it("o foco dentro do aviso também pausa", () => {
        const onDismiss = renderToasts([{ id: 3, text: "Editado", actions: [{ label: "Desfazer", onClick: vi.fn() }] }]);
        fireEvent.focus(screen.getByRole("button", { name: "Desfazer" }));
        act(() => vi.advanceTimersByTime(30_000));
        expect(onDismiss).not.toHaveBeenCalled();
    });
});
