import { afterEach, describe, expect, it } from "vitest";
import { Metrics, metrics } from "./metrics";
import { logStage, setLogOutput } from "./log";

describe("Metrics", () => {
    it("renderiza contadores e somas no formato do Prometheus", () => {
        const m = new Metrics();
        m.jobAccepted();
        m.track("download", true);
        m.track("download", true);
        m.track("download", false);
        m.track("metadata", true);
        m.stage("download", 1500, true);
        m.stage("download", 500, false);
        const text = m.render({ activeJobs: 1, queuedJobs: 3 });

        expect(text).toContain("# TYPE mp3dl_jobs_total counter\nmp3dl_jobs_total 1\n");
        expect(text).toContain("mp3dl_jobs_active 1\n");
        expect(text).toContain("mp3dl_jobs_queued 3\n");
        expect(text).toContain('mp3dl_tracks_total{kind="download",result="ok"} 2\n');
        expect(text).toContain('mp3dl_tracks_total{kind="download",result="failed"} 1\n');
        expect(text).toContain('mp3dl_tracks_total{kind="metadata",result="failed"} 0\n');
        expect(text).toContain('mp3dl_stage_duration_seconds_sum{stage="download"} 2\n');
        expect(text).toContain('mp3dl_stage_duration_seconds_count{stage="download"} 2\n');
        expect(text).toContain('mp3dl_stage_duration_seconds_count{stage="zip"} 0\n');
        expect(text).toContain('mp3dl_stage_failures_total{stage="download"} 1\n');
        expect(text.endsWith("\n")).toBe(true);
    });
});

describe("logStage", () => {
    afterEach(() => setLogOutput(null));

    it("escreve uma linha JSON e alimenta as métricas", () => {
        const lines: string[] = [];
        setLogOutput((l) => lines.push(l));
        const before = metrics.render({ activeJobs: 0, queuedJobs: 0 }).match(/_count\{stage="tags"\} (\d+)/)![1];
        logStage({ stage: "tags", durationMs: 12.4, ok: true, attempt: undefined, bytes: 10 });

        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0]);
        expect(parsed).toMatchObject({ level: "info", stage: "tags", durationMs: 12, ok: true, bytes: 10 });
        expect(parsed).not.toHaveProperty("attempt");
        expect(typeof parsed.ts).toBe("string");
        const after = metrics.render({ activeJobs: 0, queuedJobs: 0 }).match(/_count\{stage="tags"\} (\d+)/)![1];
        expect(Number(after)).toBe(Number(before) + 1);
    });
});
