import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { appendLog, MAX_LOG_LINES, ProgressPanel, type JobView } from "./ProgressPanel";

const base: JobView = { status: "downloading", percent: 40, index: 2, total: 5, logs: [] };

describe("ProgressPanel", () => {
    it("mostra a posição na fila (status queued)", () => {
        render(<ProgressPanel job={{ ...base, status: "queued", queuePosition: 3, percent: 0 }} onClose={vi.fn()} />);
        expect(screen.getByText("Na fila")).toBeInTheDocument();
        expect(screen.getByText(/posição 3/)).toBeInTheDocument();
    });

    it("cancela enquanto baixa", async () => {
        const onCancel = vi.fn();
        render(<ProgressPanel job={base} onClose={vi.fn()} onCancel={onCancel} />);
        await userEvent.click(screen.getByRole("button", { name: "Cancelar" }));
        expect(onCancel).toHaveBeenCalled();
    });

    it("concluído com falhas: resumo e tentar de novo só as que falharam", async () => {
        const onRetryFailed = vi.fn();
        const onRedownload = vi.fn();
        render(
            <ProgressPanel
                job={{ ...base, status: "completed", percent: 100, failedIds: ["x", "y"], downloadUrl: "/z" }}
                onClose={vi.fn()}
                onRetryFailed={onRetryFailed}
                onRedownload={onRedownload}
            />
        );
        expect(screen.getByText("Concluído com falhas")).toBeInTheDocument();
        expect(screen.getByText("3 de 5 baixadas · 2 falharam")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Tentar de novo as que falharam" }));
        expect(onRetryFailed).toHaveBeenCalled();
        await userEvent.click(screen.getByRole("button", { name: "Baixar novamente" }));
        expect(onRedownload).toHaveBeenCalled();
    });

    it("servidor ocupado: contagem regressiva antes de liberar o Tentar de novo", () => {
        vi.useFakeTimers();
        const onRetry = vi.fn();
        render(
            <ProgressPanel
                job={{
                    ...base,
                    status: "error",
                    error: { kind: "busy", title: "Servidor ocupado", message: "Ocupado", retryAfter: 3 },
                    retryAt: Date.now() + 3000,
                }}
                onClose={vi.fn()}
                onRetry={onRetry}
            />
        );
        expect(screen.getByText("Servidor ocupado")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Tentar de novo em 3 s" })).toBeDisabled();
        act(() => vi.advanceTimersByTime(3100));
        const btn = screen.getByRole("button", { name: "Tentar de novo" });
        expect(btn).toBeEnabled();
        act(() => btn.click());
        expect(onRetry).toHaveBeenCalled();
        vi.useRealTimers();
    });

    it("log guarda só as últimas linhas e conta as ocultas", async () => {
        let job: JobView = { ...base };
        for (let i = 0; i < MAX_LOG_LINES + 25; i++) job = appendLog(job, { time: "t", text: `linha ${i}` });
        expect(job.logs).toHaveLength(MAX_LOG_LINES);
        expect(job.droppedLogs).toBe(25);
        render(<ProgressPanel job={job} onClose={vi.fn()} />);
        await userEvent.click(screen.getByRole("button", { name: "Ver log" }));
        expect(screen.getByText("25 linhas anteriores ocultas")).toBeInTheDocument();
    });
});
