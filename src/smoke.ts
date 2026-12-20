/**
 * Teste de fumaça do yt-dlp: extrai um vídeo fixo com a MESMA configuração do app
 * (proxy do pool, PO token, cookies, extras) e sai com código != 0 se falhar.
 *
 *   npm run smoke                       (local, depois de `npm run build`)
 *   docker exec mp3-app node dist/smoke.js   (no container; o deploy.sh usa isto)
 *
 * SMOKE_VIDEO_ID troca o vídeo testado.
 */
import { config } from "./config";
import { proxyPool } from "./helper/proxyPool";
import { buildArgs, runYtDlp } from "./helper/ytdlp";
import { isVideoId } from "./helper/validation";

async function main(): Promise<number> {
    const id = process.env.SMOKE_VIDEO_ID?.trim() || "jNQXAC9IVRw"; // "Me at the zoo": curto e estável
    if (!isVideoId(id)) {
        console.error(`[smoke] SMOKE_VIDEO_ID inválido: ${id}`);
        return 2;
    }
    const pool = proxyPool();
    const lease = pool.acquire("smoke");
    let printed = "";
    const result = await runYtDlp(
        buildArgs(["--simulate", "--no-playlist", "--print", "id"], `https://www.youtube.com/watch?v=${id}`, undefined, undefined, { lease }),
        { timeoutMs: config.ytdlp.topicLookupTimeoutMs * 4, lease, onStdoutLine: (line) => (printed += line.trim()) }
    );
    const via = lease ? `via ${lease.id} (${lease.maskedUrl})` : "sem proxy";
    if (result.code === 0 && printed === id) {
        console.log(`[smoke] OK ${via}`);
        return 0;
    }
    const why = result.timedOut ? "tempo esgotado" : `${result.failure?.kind ?? "erro"}: ${result.failure?.hint || result.stderr.slice(-500).trim()}`;
    console.error(`[smoke] FALHOU ${via} — ${why}`);
    return 1;
}

main().then(
    (code) => process.exit(code),
    (err) => {
        console.error("[smoke]", (err as Error).message);
        process.exit(1);
    }
);
