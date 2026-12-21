/**
 * Métricas agregadas em memória, expostas em GET /metrics no formato texto do Prometheus.
 * Só contadores e somas — nada de IDs, URLs, IPs ou títulos.
 */
export type Stage = "list" | "metadata_music" | "metadata_batch" | "download" | "tags" | "zip";
export type TrackKind = "download" | "metadata";

const STAGES: Stage[] = ["list", "metadata_music", "metadata_batch", "download", "tags", "zip"];
const KINDS: TrackKind[] = ["download", "metadata"];

type StageStats = { sumMs: number; count: number; failed: number };

export class Metrics {
    private jobsTotal = 0;
    private readonly tracks = new Map<string, number>();
    private readonly stages = new Map<Stage, StageStats>(STAGES.map((s) => [s, { sumMs: 0, count: 0, failed: 0 }]));

    jobAccepted() {
        this.jobsTotal++;
    }

    track(kind: TrackKind, ok: boolean) {
        const key = `${kind}|${ok ? "ok" : "failed"}`;
        this.tracks.set(key, (this.tracks.get(key) ?? 0) + 1);
    }

    stage(stage: Stage, durationMs: number, ok: boolean) {
        const s = this.stages.get(stage);
        if (!s) return;
        s.sumMs += Math.max(0, durationMs);
        s.count++;
        if (!ok) s.failed++;
    }

    /** Texto no formato de exposição do Prometheus (0.0.4). */
    render(gauges: { activeJobs: number; queuedJobs: number }): string {
        const lines: string[] = [];
        const metric = (name: string, type: string, help: string, samples: [labels: string, value: number][]) => {
            lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
            for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
        };

        metric("mp3dl_jobs_total", "counter", "Downloads (jobs) aceitos desde o início do processo.", [["", this.jobsTotal]]);
        metric("mp3dl_jobs_active", "gauge", "Jobs baixando ou compactando agora.", [["", gauges.activeJobs]]);
        metric("mp3dl_jobs_queued", "gauge", "Jobs esperando na fila.", [["", gauges.queuedJobs]]);
        metric(
            "mp3dl_tracks_total",
            "counter",
            "Faixas processadas por tipo (download; metadata = metadados oficiais vs. inferidos do título).",
            KINDS.flatMap((kind) =>
                (["ok", "failed"] as const).map(
                    (result): [string, number] => [`{kind="${kind}",result="${result}"}`, this.tracks.get(`${kind}|${result}`) ?? 0]
                )
            )
        );
        const stageSamples = (pick: (s: StageStats) => number) =>
            STAGES.map((stage): [string, number] => [`{stage="${stage}"}`, pick(this.stages.get(stage)!)]);
        lines.push(
            "# HELP mp3dl_stage_duration_seconds Duração de cada etapa (lista, lote de metadados, download, tags, zip).",
            "# TYPE mp3dl_stage_duration_seconds summary"
        );
        for (const [labels, v] of stageSamples((s) => s.sumMs / 1000)) lines.push(`mp3dl_stage_duration_seconds_sum${labels} ${v}`);
        for (const [labels, v] of stageSamples((s) => s.count)) lines.push(`mp3dl_stage_duration_seconds_count${labels} ${v}`);
        metric("mp3dl_stage_failures_total", "counter", "Etapas que terminaram com falha.", stageSamples((s) => s.failed));
        return lines.join("\n") + "\n";
    }
}

export const metrics = new Metrics();
