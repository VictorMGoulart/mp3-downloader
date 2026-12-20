import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, buildConfig, resolveCookiesFile, splitArgs } from "./config";

const COOKIES = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n";

let tmp: string;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-test-"));
});
afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe("proxies", () => {
    it("sem proxy: pool vazio e sem checagem", () => {
        const c = buildConfig({}, tmp);
        expect(c.proxy.urls).toEqual([]);
        expect(c.proxy.sessionTemplate).toBeUndefined();
        expect(c.proxy.healthcheck).toBe(false);
        expect(c.proxy).toMatchObject({ failsToOpen: 3, cooldownMinMinutes: 5, cooldownMaxMinutes: 60, maxSwaps: 3 });
    });

    it("junta YTDLP_PROXY, YTDLP_PROXIES e YTDLP_PROXIES_FILE, sem repetir", () => {
        fs.writeFileSync(path.join(tmp, "proxies.txt"), "# comentário\nhttp://c:3\n\n  socks5h://d:4  # fim\nhttp://a:1\n");
        const c = buildConfig(
            {
                YTDLP_PROXY: "http://a:1",
                YTDLP_PROXIES: "http://b:2, http://a:1",
                YTDLP_PROXIES_FILE: "proxies.txt",
                YTMUSIC_FALLBACK: "false",
            },
            tmp
        );
        expect(c.proxy.urls).toEqual(["http://a:1", "http://b:2", "http://c:3", "socks5h://d:4"]);
        expect(c.proxy.healthcheck).toBe(true);
    });

    it("aceita template de sessão e permite desligar a checagem", () => {
        const c = buildConfig(
            { YTDLP_PROXY_SESSION_TEMPLATE: "http://user-session-{session}:pw@gw.example:7777", YTDLP_PROXY_HEALTHCHECK: "false" },
            tmp
        );
        expect(c.proxy.sessionTemplate).toContain("{session}");
        expect(c.proxy.healthcheck).toBe(false);
    });

    it("SOCKS é aceito quando o fallback do YouTube Music está desligado", () => {
        expect(buildConfig({ YTDLP_PROXY: "socks5://h:1080", YTMUSIC_FALLBACK: "false" }, tmp).proxy.urls).toEqual(["socks5://h:1080"]);
    });

    it("lê PO token provider e pasta de cache", () => {
        const c = buildConfig({ YTDLP_POT_PROVIDER_URL: "http://bgutil:4416", DATA_DIR: "data" }, tmp);
        expect(c.ytdlp.potProviderUrl).toBe("http://bgutil:4416");
        expect(c.ytdlp.cacheDir).toBe(path.resolve(tmp, "data", ".ytdlp-cache"));
    });
});

describe("buildConfig", () => {
    it("usa padrões de desenvolvimento", () => {
        const c = buildConfig({}, tmp);
        expect(c.server.port).toBe(3000);
        expect(c.isProd).toBe(false);
        expect(c.server.trustProxy).toBe(false);
        expect(c.limits.rateLimitPerWindow).toBe(0);
        expect(c.limits.minFreeDiskMb).toBe(0);
        expect(c.storage.dataDir).toBe(path.resolve(tmp, "tmp_downloads"));
        expect(c.ytdlp.bin).toBe("yt-dlp");
    });

    it("ajusta padrões em produção", () => {
        const c = buildConfig({ NODE_ENV: "production" }, tmp);
        expect(c.server.trustProxy).toBe(true);
        expect(c.limits.rateLimitPerWindow).toBeGreaterThan(0);
        expect(c.ytdlp.topicLookup).toBe(true);
        expect(c.limits.minFreeDiskMb).toBe(2048);
        expect(c.server.clientIpHeader).toBe("");
        expect(c.limits.maxVideoDurationSeconds).toBe(1200);
        expect(c.limits.dailyTrackQuotaPerIp).toBe(300);
        expect(c.limits.abandonedJobMinutes).toBe(10);
        expect(c.turnstile.secretKey).toBeUndefined();
    });

    it("limites novos ficam desligados em dev", () => {
        const c = buildConfig({}, tmp);
        expect(c.limits.maxVideoDurationSeconds).toBe(0);
        expect(c.limits.dailyTrackQuotaPerIp).toBe(0);
        expect(c.limits.maxSseClientsPerJob).toBe(3);
        expect(c.limits.maxSseClientsPerIp).toBe(10);
    });

    it("lê o cabeçalho de IP do proxy e o mínimo de disco", () => {
        const c = buildConfig({ CLIENT_IP_HEADER: "CF-Connecting-IP", MIN_FREE_DISK_MB: "0" }, tmp);
        expect(c.server.clientIpHeader).toBe("cf-connecting-ip");
        expect(c.limits.minFreeDiskMb).toBe(0);
    });

    it("lê valores da env", () => {
        const c = buildConfig(
            {
                PORT: "8080",
                CORS_ORIGINS: "https://a.com, https://b.com",
                YTDLP_TOPIC_LOOKUP: "false",
                YTDLP_PROXY: "http://user:pass@proxy:8080",
                MAX_TRACKS_PER_JOB: "10",
                DATA_DIR: "data",
            },
            tmp
        );
        expect(c.server.port).toBe(8080);
        expect(c.server.corsOrigins).toEqual(["https://a.com", "https://b.com"]);
        expect(c.ytdlp.topicLookup).toBe(false);
        expect(c.proxy.urls).toEqual(["http://user:pass@proxy:8080"]);
        expect(c.limits.maxTracksPerJob).toBe(10);
        expect(c.storage.dataDir).toBe(path.resolve(tmp, "data"));
    });

    it("ignora valores vazios", () => {
        expect(buildConfig({ PORT: "  ", YTDLP_PATH: "" }, tmp).server.port).toBe(3000);
    });

    it.each([
        [{ PORT: "abc" }, /PORT/],
        [{ PORT: "70000" }, /PORT/],
        [{ MAX_TRACKS_PER_JOB: "-1" }, /MAX_TRACKS_PER_JOB/],
        [{ TRUST_PROXY: "talvez" }, /TRUST_PROXY/],
        [{ YTDLP_PO_TOKEN: "semformato" }, /YTDLP_PO_TOKEN/],
        [{ COOKIES_PATH: "nao-existe.txt" }, /COOKIES_PATH/],
        [{ YTDLP_PROXY: "ftp://host:21" }, /YTDLP_PROXIES/],
        [{ YTDLP_PROXIES: "http://ok:1,nao é url" }, /YTDLP_PROXIES/],
        [{ YTDLP_PROXIES_FILE: "nao-existe.txt" }, /YTDLP_PROXIES_FILE/],
        [{ YTDLP_PROXY_SESSION_TEMPLATE: "http://u:p@host:1" }, /\{session\}/],
        [{ YTDLP_PROXY: "socks5://host:1080" }, /YTMUSIC_FALLBACK/],
        [{ YTDLP_POT_PROVIDER_URL: "bgutil:4416" }, /YTDLP_POT_PROVIDER_URL/],
        [{ PROXY_MAX_SWAPS: "-1" }, /PROXY_MAX_SWAPS/],
    ])("rejeita %o", (env, msg) => {
        expect(() => buildConfig(env, tmp)).toThrow(ConfigError);
        expect(() => buildConfig(env, tmp)).toThrow(msg);
    });

    it("aceita PO token no formato correto", () => {
        expect(buildConfig({ YTDLP_PO_TOKEN: "mweb.gvs+AbC123==" }, tmp).ytdlp.poToken).toBe("mweb.gvs+AbC123==");
    });
});

describe("splitArgs", () => {
    it("divide respeitando aspas", () => {
        expect(splitArgs(`--sleep-requests 1 --user-agent "Mozilla 5.0" --x 'a b'`)).toEqual([
            "--sleep-requests",
            "1",
            "--user-agent",
            "Mozilla 5.0",
            "--x",
            "a b",
        ]);
        expect(splitArgs(undefined)).toEqual([]);
    });
});

describe("resolveCookiesFile", () => {
    const cfg = (env: Record<string, string>) => buildConfig({ DATA_DIR: "data", ...env }, tmp);
    const read = (p: string | null) => fs.readFileSync(p!, "utf8");

    it("retorna null sem cookies", () => {
        expect(resolveCookiesFile(cfg({}), tmp)).toBeNull();
    });

    it("grava COOKIES_TXT numa cópia em DATA_DIR", () => {
        const p = resolveCookiesFile(cfg({ COOKIES_TXT: COOKIES }), tmp);
        expect(p).toBe(path.join(tmp, "data", "cookies.txt"));
        expect(read(p)).toBe(COOKIES);
    });

    it("em produção grava a cópia no tmp (tmpfs), fora de DATA_DIR", () => {
        const prod = buildConfig({ NODE_ENV: "production", DATA_DIR: "data", COOKIES_TXT: COOKIES }, tmp);
        const p = resolveCookiesFile(prod, tmp, path.join(tmp, "tmpfs"));
        expect(p).toBe(path.join(tmp, "tmpfs", "mp3-downloader-secrets", "cookies.txt"));
        expect(fs.existsSync(path.join(tmp, "data", "cookies.txt"))).toBe(false);
        expect(read(p)).toBe(COOKIES);
    });

    it("aceita \\n literal em COOKIES_TXT (painéis de uma linha)", () => {
        const p = resolveCookiesFile(cfg({ COOKIES_TXT: COOKIES.replace(/\n/g, "\\n") }), tmp);
        expect(read(p)).toBe(COOKIES);
    });

    it("decodifica COOKIES_BASE64", () => {
        const p = resolveCookiesFile(cfg({ COOKIES_BASE64: Buffer.from(COOKIES).toString("base64") }), tmp);
        expect(read(p)).toBe(COOKIES);
    });

    it("copia COOKIES_PATH", () => {
        fs.writeFileSync(path.join(tmp, "mine.txt"), COOKIES);
        const p = resolveCookiesFile(cfg({ COOKIES_PATH: "mine.txt" }), tmp);
        expect(read(p)).toBe(COOKIES);
    });

    it("detecta ./cookies.txt legado", () => {
        fs.writeFileSync(path.join(tmp, "cookies.txt"), COOKIES);
        expect(read(resolveCookiesFile(cfg({}), tmp))).toBe(COOKIES);
    });

    it("rejeita conteúdo que não é cookies.txt", () => {
        expect(() => resolveCookiesFile(cfg({ COOKIES_TXT: "lixo" }), tmp)).toThrow(ConfigError);
    });
});
