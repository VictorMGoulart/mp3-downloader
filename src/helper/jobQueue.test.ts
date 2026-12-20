import { describe, expect, it } from "vitest";
import { JobQueue, TrackTimeEstimator, estimateRetryAfter } from "./jobQueue";
import { ProgressTracker } from "./jobProgress";

const tick = () => new Promise((r) => setImmediate(r));

function deferredStarter() {
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const start = (job: string) =>
        new Promise<void>((resolve) => {
            started.push(job);
            finish.set(job, resolve);
        });
    return { started, finish, start };
}

describe("JobQueue", () => {
    it("começa até o limite, enfileira em ordem e recusa quando cheia", () => {
        const { started, start } = deferredStarter();
        const q = new JobQueue<string>(1, 2, start);
        expect(q.submit("a")).toBe("started");
        expect(q.submit("b")).toBe("queued");
        expect(q.submit("c")).toBe("queued");
        expect(q.full).toBe(true);
        expect(q.submit("d")).toBe("full");
        expect(started).toEqual(["a"]);
        expect(q.position("b")).toBe(1);
        expect(q.position("c")).toBe(2);
        expect(q.position("a")).toBe(0);
    });

    it("quando um job termina, o primeiro da fila começa e as posições são avisadas", async () => {
        const { started, finish, start } = deferredStarter();
        let changes = 0;
        const q = new JobQueue<string>(1, 5, start, () => changes++);
        q.submit("a");
        q.submit("b");
        q.submit("c");
        finish.get("a")!();
        await tick();
        expect(started).toEqual(["a", "b"]);
        expect(q.position("c")).toBe(1);
        expect(changes).toBe(1);
    });

    it("job que falha também libera o slot", async () => {
        const started: string[] = [];
        const q = new JobQueue<string>(1, 5, async (j) => {
            started.push(j);
            if (j === "a") throw new Error("x");
        });
        q.submit("a");
        q.submit("b");
        await tick();
        expect(started).toEqual(["a", "b"]);
    });

    it("remove tira da fila e atualiza as posições", () => {
        const { start } = deferredStarter();
        let changes = 0;
        const q = new JobQueue<string>(1, 5, start, () => changes++);
        q.submit("a");
        q.submit("b");
        q.submit("c");
        expect(q.remove("b")).toBe(true);
        expect(q.remove("a")).toBe(false);
        expect(q.position("c")).toBe(1);
        expect(changes).toBe(1);
    });

    it("MAX_QUEUED_JOBS=0 mantém o comportamento antigo (recusa na hora)", () => {
        const q = new JobQueue<string>(1, 0, () => new Promise(() => {}));
        q.submit("a");
        expect(q.submit("b")).toBe("full");
    });
});

describe("estimativas", () => {
    it("Retry-After usa o job mais adiantado e fica entre 30 s e 1 h", () => {
        expect(estimateRetryAfter([10, 4], 15)).toBe(60);
        expect(estimateRetryAfter([], 15)).toBe(30);
        expect(estimateRetryAfter([10_000], 15)).toBe(3600);
    });

    it("média móvel do tempo por faixa", () => {
        const e = new TrackTimeEstimator(10, 0.5);
        e.record(40_000, 2); // 20 s/faixa
        expect(e.secondsPerTrack).toBe(15);
        e.record(0, 0); // ignorado
        expect(e.secondsPerTrack).toBe(15);
    });
});

describe("ProgressTracker", () => {
    it("mantém o percentual geral de forma incremental", () => {
        const p = new ProgressTracker(4);
        p.set(0, 50);
        p.set(1, 100);
        expect(p.overall).toBe(37.5);
        p.set(0, 100);
        p.set(0, 20); // nova tentativa recomeça do zero
        expect(p.overall).toBe(30);
        p.set(9, 100); // fora do intervalo: ignorado
        p.set(2, 150); // limitado a 100
        expect(p.overall).toBe(55);
        expect(new ProgressTracker(0).overall).toBe(0);
    });
});
