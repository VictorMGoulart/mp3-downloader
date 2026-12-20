import { useEffect, useRef, useState } from "react";
import type { JobStatus } from "../types";
import { formatWait, isRetryable, type UiError } from "../lib/errors";
import { plural, pluralWord } from "../lib/plural";
import { IconBell, IconX } from "./Icons";

export type LogLine = { time: string; text: string; kind?: "error" | "success" };

export const MAX_LOG_LINES = 200;

export type JobView = {
    status: JobStatus | "starting";
    percent: number;
    index: number;
    total: number;
    current?: string;
    message?: string;
    downloadUrl?: string;
    /** Posição na fila do servidor (status "queued"). */
    queuePosition?: number;
    /** Faixas que falharam (ficaram fora do ZIP). */
    failedIds?: string[];
    /** Falha ao iniciar (503/429/disco cheio...), com Retry-After. */
    error?: UiError;
    /** Quando o erro permite tentar de novo (ms desde a época). */
    retryAt?: number;
    logs: LogLine[];
    /** Linhas antigas descartadas do log (só as últimas MAX_LOG_LINES ficam). */
    droppedLogs?: number;
};

export const isJobRunning = (j: Pick<JobView, "status"> | null): boolean =>
    j !== null && j.status !== "completed" && j.status !== "error";

/** Adiciona uma linha ao log, ignorando repetição imediata e mantendo só as últimas MAX_LOG_LINES. */
export function appendLog(j: JobView, line: LogLine): JobView {
    const last = j.logs[j.logs.length - 1];
    if (last && last.text === line.text) return j;
    const logs = [...j.logs, line];
    const extra = Math.max(0, logs.length - MAX_LOG_LINES);
    return extra
        ? { ...j, logs: logs.slice(extra), droppedLogs: (j.droppedLogs ?? 0) + extra }
        : { ...j, logs };
}

const LABEL: Record<JobView["status"], string> = {
    starting: "Iniciando",
    queued: "Na fila",
    pending: "Preparando",
    downloading: "Baixando",
    zipping: "Compactando",
    completed: "Concluído",
    error: "Erro",
};

export function jobLabel(job: JobView): string {
    if (job.status === "error" && job.error) return job.error.title;
    if (job.status === "completed" && job.failedIds?.length) return "Concluído com falhas";
    return LABEL[job.status];
}

function summary(job: JobView): string {
    const failed = job.failedIds?.length ?? 0;
    const ok = job.total - failed;
    const base = `${ok} de ${job.total} ${pluralWord(ok, { one: "baixada", other: "baixadas" })}`;
    return failed ? `${base} · ${failed} ${pluralWord(failed, { one: "falhou", other: "falharam" })}` : base;
}

export function describeJob(job: JobView): string {
    switch (job.status) {
        case "queued":
            return job.queuePosition ? `posição ${job.queuePosition} · aguardando vaga no servidor` : "aguardando vaga no servidor";
        case "downloading":
            return job.current || "Baixando";
        case "zipping":
            return "Gerando arquivo ZIP";
        case "completed":
            return summary(job);
        case "error":
            return job.error?.message || job.message || "Falha no download";
        default:
            return "Preparando";
    }
}

function useCountdown(until: number | undefined): number {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (!until || until <= Date.now()) return;
        setNow(Date.now());
        const t = setInterval(() => {
            setNow(Date.now());
            if (Date.now() >= until) clearInterval(t);
        }, 1000);
        return () => clearInterval(t);
    }, [until]);
    return until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
}

type Props = {
    job: JobView;
    onClose: () => void;
    /** Cancela o download em andamento (descarta no servidor). */
    onCancel?: () => void;
    /** Repete o pedido que falhou ao iniciar (mesma seleção). */
    onRetry?: () => void;
    /** Baixa de novo só as faixas que falharam. */
    onRetryFailed?: () => void;
    /** Baixa o ZIP pronto de novo (verifica se ainda existe no servidor). */
    onRedownload?: () => void;
    /** Aviso do sistema ao terminar; undefined = navegador sem suporte. */
    notify?: { enabled: boolean; onToggle: () => void };
};

export function ProgressPanel({ job, onClose, onCancel, onRetry, onRetryFailed, onRedownload, notify }: Props) {
    const [showLog, setShowLog] = useState(false);
    const logRef = useRef<HTMLDivElement>(null);
    const done = job.status === "completed" || job.status === "error";
    const partial = job.status === "completed" && (job.failedIds?.length ?? 0) > 0;
    const wait = useCountdown(job.retryAt);
    const retryable = job.status === "error" && job.error && isRetryable(job.error) && onRetry;
    const variant = partial ? "is-partial" : job.error?.kind === "diskFull" ? "is-disk" : "";
    const failedCount = job.failedIds?.length ?? 0;

    useEffect(() => {
        if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
    }, [job.logs, showLog]);

    return (
        <section className={`dock dock-progress is-${job.status} ${variant}`} aria-label="Progresso do download">
            <div className="progress-head">
                <span className="progress-state">{jobLabel(job)}</span>
                <span className="progress-current" title={describeJob(job)}>
                    {describeJob(job)}
                </span>
                {!job.error && job.status !== "queued" && (
                    <span className="progress-num">
                        {job.total > 0 && !done && `${job.index} de ${job.total} prontas · `}
                        {job.percent}%
                    </span>
                )}
                {!done && onCancel && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
                        Cancelar
                    </button>
                )}
                {done && (
                    <button type="button" className="btn-icon" aria-label="Fechar" onClick={onClose}>
                        <IconX />
                    </button>
                )}
            </div>

            {!job.error && (
                <div
                    className={`progress-track ${job.status === "queued" ? "is-indeterminate" : ""}`}
                    role="progressbar"
                    aria-label="Progresso"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={job.status === "queued" ? undefined : job.percent}
                >
                    <div className="progress-fill" style={{ width: `${job.percent}%` }} />
                </div>
            )}

            <div className="progress-foot">
                <button type="button" className="link" onClick={() => setShowLog((s) => !s)} aria-expanded={showLog}>
                    {showLog ? "Ocultar log" : "Ver log"}
                </button>
                {notify && !done && (
                    <button
                        type="button"
                        className={`link link-toggle ${notify.enabled ? "is-on" : ""}`}
                        aria-pressed={notify.enabled}
                        onClick={notify.onToggle}
                    >
                        <IconBell width={13} height={13} />
                        Avisar quando terminar
                    </button>
                )}
                <span className="progress-actions">
                    {retryable && (
                        <button type="button" className="btn btn-sm" disabled={wait > 0} onClick={onRetry}>
                            {wait > 0 ? `Tentar de novo em ${formatWait(wait)}` : "Tentar de novo"}
                        </button>
                    )}
                    {partial && onRetryFailed && (
                        <button type="button" className="btn btn-sm" onClick={onRetryFailed}>
                            Tentar de novo {failedCount === 1 ? "a que falhou" : "as que falharam"}
                        </button>
                    )}
                    {job.status === "completed" && job.downloadUrl && onRedownload && (
                        <button type="button" className="btn btn-sm btn-ghost" onClick={onRedownload}>
                            Baixar novamente
                        </button>
                    )}
                </span>
            </div>

            {showLog && (
                <div className="log" ref={logRef}>
                    {job.droppedLogs ? (
                        <div className="log-dropped">
                            {plural(job.droppedLogs, "linha anterior oculta", "linhas anteriores ocultas")}
                        </div>
                    ) : null}
                    {job.logs.map((l, i) => (
                        <div key={i + (job.droppedLogs ?? 0)} className={l.kind ? `log-${l.kind}` : undefined}>
                            <span className="log-time">{l.time}</span> {l.text}
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}
