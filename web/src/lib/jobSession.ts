import type { DownloadRequestVideo } from "../api";

/**
 * Job em andamento guardado na sessionStorage: sobrevive a um recarregamento (F5) da aba,
 * mas não a fechar a aba. Guarda também as faixas pedidas, para marcar o histórico e
 * "tentar de novo as que falharam" depois de recarregar.
 */
export type JobVideo = DownloadRequestVideo & { originalId?: string };

export type SavedJob = {
    jobId: string;
    videos: JobVideo[];
    zipName?: string;
    startedAt: number;
};

export const JOB_KEY = "mp3dl_active_job_v1";

export function saveJob(job: SavedJob, storage: Storage = sessionStorage): void {
    try {
        storage.setItem(JOB_KEY, JSON.stringify(job));
    } catch {
        // sem armazenamento: só não dá para retomar depois de recarregar
    }
}

export function loadJob(storage: Storage = sessionStorage): SavedJob | null {
    try {
        const raw = storage.getItem(JOB_KEY);
        if (!raw) return null;
        const data = JSON.parse(raw);
        if (!data || typeof data.jobId !== "string" || !Array.isArray(data.videos)) return null;
        return data as SavedJob;
    } catch {
        return null;
    }
}

export function clearJob(storage: Storage = sessionStorage): void {
    try {
        storage.removeItem(JOB_KEY);
    } catch {
        // ignora
    }
}
