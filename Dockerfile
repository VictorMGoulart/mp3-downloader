# Imagens base fixadas por digest (o Dependabot atualiza tag + digest juntos).
# Deno 2.9.9: runtime JS que o yt-dlp usa nos desafios do YouTube. O digest garante o binário
# (substitui o antigo "curl https://deno.land/install.sh | sh", sem verificação).
FROM denoland/deno:bin-2.9.9@sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9 AS deno

# ---------- Build (frontend + backend) ----------
FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS build
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json vitest.config.mts ./
COPY src ./src
COPY web ./web
RUN npm run build && npm prune --omit=dev


# ---------- Runtime ----------
FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370

# HOME/caches apontam para áreas graváveis: a raiz do container é somente leitura (deploy/compose.yml).
#   /tmp        tmpfs (cookies, arquivos temporários do pip/ffmpeg)
#   /data       volume (downloads, cache do yt-dlp/deno, yt-dlp atualizado)
ENV NODE_ENV=production \
    PATH="/opt/venv/bin:/usr/local/bin:$PATH" \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/tmp \
    XDG_CACHE_HOME=/data/.cache \
    DENO_DIR=/data/.cache/deno \
    YTDLP_UPDATE_DIR=/data/ytdlp \
    PYTHONPATH=/data/ytdlp/current

# ffmpeg para conversão em MP3; python para o yt-dlp.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=deno /deno /usr/local/bin/deno

# venv do root (só leitura para o app). Atualizações do yt-dlp vão para /data (ver entrypoint.sh).
COPY requirements.txt /opt/requirements.txt
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install -r /opt/requirements.txt \
    && useradd --no-create-home --home-dir /tmp --uid 10001 app \
    && deno --version

# Código da aplicação pertence ao root: o processo (uid 10001) só lê.
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY package.json entrypoint.sh ./
RUN chmod 755 entrypoint.sh && chmod -R a+rX /app /opt/venv

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["node", "dist/server.js"]
