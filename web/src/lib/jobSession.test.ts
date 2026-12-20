import { describe, expect, it } from "vitest";
import { clearJob, loadJob, saveJob } from "./jobSession";
import { makeVideo } from "../test/fixtures";

describe("jobSession", () => {
    it("salva, lê e apaga o job ativo", () => {
        const v = makeVideo("a");
        saveJob({ jobId: "j1", videos: [v], zipName: "mix", startedAt: 1 }, localStorage);
        expect(loadJob(localStorage)).toMatchObject({ jobId: "j1", zipName: "mix", videos: [{ id: "a" }] });
        clearJob(localStorage);
        expect(loadJob(localStorage)).toBeNull();
    });

    it("ignora conteúdo inválido", () => {
        localStorage.setItem("mp3dl_active_job_v1", "{oops");
        expect(loadJob(localStorage)).toBeNull();
        localStorage.setItem("mp3dl_active_job_v1", JSON.stringify({ jobId: 3 }));
        expect(loadJob(localStorage)).toBeNull();
    });
});
