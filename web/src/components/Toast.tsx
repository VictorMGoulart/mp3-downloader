import { useEffect, useRef, useState } from "react";

export type ToastAction = { label: string; onClick: () => void };

export type ToastMsg = {
    id: number;
    text: string;
    kind?: "error" | "info";
    actions?: ToastAction[];
};

/** Quanto tempo cada aviso fica na tela. Erros ficam até serem fechados. */
export function toastDuration(t: Pick<ToastMsg, "kind" | "actions">): number | null {
    if (t.kind === "error") return null;
    return t.actions?.length ? 10_000 : 5000;
}

function ToastItem({ toast, onDismiss }: { toast: ToastMsg; onDismiss: (id: number) => void }) {
    const duration = toastDuration(toast);
    const [paused, setPaused] = useState(false);
    const remaining = useRef(duration ?? 0);

    // Conta só o tempo em que o aviso não está com o ponteiro em cima nem com foco dentro.
    useEffect(() => {
        if (duration === null || paused) return;
        const started = Date.now();
        const timer = setTimeout(() => onDismiss(toast.id), remaining.current);
        return () => {
            clearTimeout(timer);
            remaining.current -= Date.now() - started;
        };
    }, [duration, paused, toast.id, onDismiss]);

    const isError = toast.kind === "error";
    return (
        <div
            className={`toast ${isError ? "is-error" : ""}`}
            role={isError ? "alert" : "status"}
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
            onFocus={() => setPaused(true)}
            onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaused(false);
            }}
        >
            <span className="toast-text">{toast.text}</span>
            {toast.actions?.map((a, i) => (
                <button
                    key={a.label}
                    type="button"
                    className={`toast-action ${i > 0 ? "is-secondary" : ""}`}
                    onClick={() => {
                        a.onClick();
                        onDismiss(toast.id);
                    }}
                >
                    {a.label}
                </button>
            ))}
            <button type="button" className="toast-close" aria-label="Fechar aviso" onClick={() => onDismiss(toast.id)}>
                ×
            </button>
        </div>
    );
}

export function Toasts({ toasts, onDismiss }: { toasts: ToastMsg[]; onDismiss: (id: number) => void }) {
    return (
        <div className="toasts">
            {toasts.map((t) => (
                <ToastItem key={t.id} toast={t} onDismiss={onDismiss} />
            ))}
        </div>
    );
}
