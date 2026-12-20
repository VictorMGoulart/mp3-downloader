import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { zipFolder } from "./zipper";
import { removeQuietly } from "./fsRetry";

describe("zipFolder", () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp3zip-"));
    });
    afterEach(() => removeQuietly(dir));

    it("guarda os MP3 sem compressão e descarta sobras", async () => {
        const src = path.join(dir, "src");
        fs.mkdirSync(src);
        const content = Buffer.alloc(4096, 7); // muito compressível: com deflate ficaria bem menor
        fs.writeFileSync(path.join(src, "a.mp3"), content);
        fs.writeFileSync(path.join(src, "b.mp3"), content);
        fs.writeFileSync(path.join(src, "a.webp"), "x");

        const out = path.join(dir, "out.zip");
        expect(await zipFolder(src, out)).toBe(2);
        expect(fs.existsSync(path.join(src, "a.webp"))).toBe(false);

        const zip = fs.readFileSync(out);
        // Cabeçalho local: método de compressão (offset 8) = 0 (store)
        expect(zip.readUInt32LE(0)).toBe(0x04034b50);
        expect(zip.readUInt16LE(8)).toBe(0);
        expect(zip.length).toBeGreaterThan(content.length * 2);
    });
});
