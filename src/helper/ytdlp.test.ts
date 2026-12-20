import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildConfig } from "../config";
import {
    buildArgs,
    buildCommonArgs,
    classifyYtDlpError,
    explainYtDlpError,
    outcomeOf,
    shellQuote,
    writeSecretConfig,
} from "./ytdlp";

const LEASE = { id: "p1", url: "http://h:1", maskedUrl: "http://h:1", scope: "test" };

const ytdlp = (env: Record<string, string> = {}) => buildConfig(env).ytdlp;

describe("buildCommonArgs", () => {
    const base = (c: ReturnType<typeof ytdlp>) => ["--no-warnings", "--ignore-config", "--cache-dir", c.cacheDir];

    it("sem configuração: só o básico, sem arquivo de segredos", () => {
        const c = ytdlp();
        const writeConfig = vi.fn(() => "/x");
        expect(buildCommonArgs(c, null, { writeConfig })).toEqual(base(c));
        expect(writeConfig).not.toHaveBeenCalled();
    });

    it("proxy e PO token vão para o arquivo de config, nunca para a linha de comando", () => {
        const c = ytdlp({
            FFMPEG_LOCATION: "/usr/bin/ffmpeg",
            YTDLP_PLAYER_CLIENT: "web,mweb",
            YTDLP_PO_TOKEN: "mweb.gvs+TOKEN",
            YTDLP_POT_PROVIDER_URL: "http://bgutil:4416",
            YTDLP_EXTRA_ARGS: "--sleep-requests 1",
        });
        const writeConfig = vi.fn(() => "/secret/x.conf");
        const args = buildCommonArgs(c, "/data/cookies.txt", { writeConfig, lease: { ...LEASE, url: "http://u:p@h:1" } });
        expect(args).toEqual([
            ...base(c),
            "--cookies",
            "/data/cookies.txt",
            "--ffmpeg-location",
            "/usr/bin/ffmpeg",
            "--extractor-args",
            "youtubepot-bgutilhttp:base_url=http://bgutil:4416",
            "--config-locations",
            "/secret/x.conf",
            "--sleep-requests",
            "1",
        ]);
        expect(writeConfig).toHaveBeenCalledWith(["--proxy 'http://u:p@h:1'", "--extractor-args 'youtube:player_client=web,mweb;po_token=mweb.gvs+TOKEN'"]);
        expect(args.join(" ")).not.toMatch(/u:p@|TOKEN/);
    });

    it("sem PO token, player_client fica na linha de comando e pode ser trocado por execução", () => {
        const c = ytdlp({ YTDLP_PLAYER_CLIENT: "web" });
        const args = buildCommonArgs(c, null, { playerClient: "android_vr", writeConfig: () => "/x" });
        expect(args).toContain("youtube:player_client=android_vr");
        expect(args).not.toContain("--config-locations");
    });
});

describe("writeSecretConfig", () => {
    it("grava 0600 em pasta 0700, reaproveita por conteúdo e recria se apagado", () => {
        const file = writeSecretConfig(["--proxy " + shellQuote("http://u:p'q@h:1")]);
        expect(fs.readFileSync(file, "utf8")).toBe("--proxy 'http://u:p'\\''q@h:1'\n");
        if (process.platform !== "win32") {
            expect(fs.statSync(file).mode & 0o777).toBe(0o600);
            expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        }
        expect(writeSecretConfig(["--proxy " + shellQuote("http://u:p'q@h:1")])).toBe(file);
        fs.rmSync(file);
        expect(fs.existsSync(writeSecretConfig(["--proxy " + shellQuote("http://u:p'q@h:1")]))).toBe(true);
    });
});

describe("buildArgs", () => {
    it("sempre separa a URL com -- no final", () => {
        const args = buildArgs(["--dump-json"], "-malicious", ytdlp(), null);
        expect(args.slice(-2)).toEqual(["--", "-malicious"]);
        expect(args).toContain("--dump-json");
    });

    it("aceita várias URLs, todas depois do --", () => {
        const args = buildArgs(["--dump-json"], ["u1", "ytsearch1:x"], ytdlp(), null);
        expect(args.slice(-3)).toEqual(["--", "u1", "ytsearch1:x"]);
    });
});

describe("classifyYtDlpError", () => {
    it.each([
        ["ERROR: Unable to connect to proxy: [Errno 111] Connection refused", "proxy", true],
        ["ERROR: [youtube] x: Unable to download API page: [Errno 111] Connection refused (caused by TransportError", "proxy", true],
        ["ERROR: [youtube] x: Unable to download API page: <urlopen error Tunnel connection failed: 407 Proxy Authentication Required> (caused by ProxyError(", "proxy", true],
        ["ERROR: Tunnel connection failed: 407 Proxy Authentication Required", "proxy", true],
        ["ERROR: [youtube] x: Sign in to confirm you're not a bot. Use --cookies", "bot", true],
        ["ERROR: [youtube] x: LOGIN_REQUIRED", "bot", true],
        ["ERROR: unable to download video data: HTTP Error 429: Too Many Requests", "ratelimited", true],
        ["ERROR: [youtube] x: Video unavailable. This content isn't available, try again later.", "ratelimited", true],
        ["ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users.", "age", false],
        ["ERROR: [youtube] x: Private video. Sign in if you've been granted access", "unavailable", false],
        ["ERROR: [youtube] x: Video unavailable", "unavailable", false],
        ["ERROR: [youtube] x: The uploader has not made this video available in your country", "unavailable", false],
        ["ERROR: [youtube] x: GVS PO Token is required for this client", "pot", false],
        ["ERROR: [youtube] x: [pot:bgutil:http] Error reaching provider", "pot", false],
        ["ERROR: [youtube] x: n challenge solving failed", "extractor", false],
        ["ERROR: [youtube] x: Signature extraction failed: Some formats may be missing", "extractor", false],
        ["ERROR: No supported JavaScript runtime could be found", "extractor", false],
        ["ERROR: [youtube] x: Requested format is not available", "extractor", false],
        ["ERROR: unable to download video data: HTTP Error 403: Forbidden", "forbidden", false],
        ["ERROR: Read timed out.", "network", false],
        ["ERROR: [Errno 104] Connection reset by peer", "network", false],
        ["ERROR: IncompleteRead(1024 bytes read)", "network", false],
        ["ERROR: HTTP Error 503: Service Unavailable", "network", false],
        ["ERROR: algo novo", "unknown", false],
    ])("%s → %s", (stderr, kind, swap) => {
        const r = classifyYtDlpError(stderr);
        expect(r.kind).toBe(kind);
        expect(r.swapProxy).toBe(swap);
    });

    it("idade e indisponível não são repetidos", () => {
        expect(classifyYtDlpError("confirm your age").retryable).toBe(false);
        expect(classifyYtDlpError("Private video").retryable).toBe(false);
        expect(classifyYtDlpError("HTTP Error 403").retryable).toBe(true);
    });

    it("traduz para o resultado do pool", () => {
        expect(outcomeOf("bot")).toBe("bot");
        expect(outcomeOf("age")).toBe("fatal");
        expect(outcomeOf("unknown")).toBe("fatal");
    });
});

describe("explainYtDlpError", () => {
    it.each([
        ["ERROR: [youtube] x: Sign in to confirm you're not a bot", /anti-bot/],
        ["ERROR: HTTP Error 429: Too Many Requests", /429/],
        ["ERROR: The playlist does not exist", /inexistente/],
        ["ERROR: [youtube] x: Private video", /privado/],
    ])("%s", (stderr, msg) => {
        expect(explainYtDlpError(stderr)).toMatch(msg);
    });

    it("retorna null para erro desconhecido", () => {
        expect(explainYtDlpError("ERROR: algo")).toBeNull();
    });
});
