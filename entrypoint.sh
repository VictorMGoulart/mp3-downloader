#!/bin/sh
set -e

# O yt-dlp vem fixado na imagem (requirements.txt). O YouTube muda com frequência e versões
# antigas param de funcionar; com YTDLP_AUTO_UPDATE=true, uma versão mais nova é instalada em
# $YTDLP_UPDATE_DIR (no volume /data, pois a raiz do container é somente leitura) em segundo plano,
# no máximo uma vez a cada 24 h. O PYTHONPATH (Dockerfile) aponta para "$YTDLP_UPDATE_DIR/current",
# que tem prioridade sobre o yt-dlp da imagem.
UPDATE_DIR="${YTDLP_UPDATE_DIR:-/data/ytdlp}"
STAMP="$UPDATE_DIR/.last-update"
INTERVAL=86400

update_ytdlp() {
  now="$(date +%s)"
  last="$(cat "$STAMP" 2>/dev/null || echo 0)"
  case "$last" in *[!0-9]*|"") last=0 ;; esac
  [ $((now - last)) -lt "$INTERVAL" ] && return 0

  echo "$now" > "$STAMP"
  target="$UPDATE_DIR/v-$now"
  # Instala numa pasta nova e só depois troca o link: um download em andamento nunca vê uma instalação pela metade.
  if pip install -q --target "$target" "yt-dlp[default]" > "$UPDATE_DIR/last-update.log" 2>&1 \
    && PYTHONPATH="$target" python3 -m yt_dlp --version > /dev/null 2>&1; then
    ln -sfn "v-$now" "$UPDATE_DIR/current.new" && mv -Tf "$UPDATE_DIR/current.new" "$UPDATE_DIR/current"
    for old in "$UPDATE_DIR"/v-*; do
      [ "$old" = "$target" ] || rm -rf "$old"
    done
    echo "[yt-dlp] atualizado para $(PYTHONPATH="$target" python3 -m yt_dlp --version 2>/dev/null)"
  else
    rm -rf "$target"
    echo "[yt-dlp] aviso: falha ao atualizar (detalhes em $UPDATE_DIR/last-update.log); seguindo com a versão atual."
  fi
}

if [ "${YTDLP_AUTO_UPDATE:-false}" = "true" ]; then
  if mkdir -p "$UPDATE_DIR" 2>/dev/null; then
    # Em segundo plano: o servidor sobe na hora; confere de hora em hora se já passaram 24 h.
    (
      sleep 60
      while true; do
        update_ytdlp || true
        sleep 3600
      done
    ) &
  else
    echo "[yt-dlp] aviso: $UPDATE_DIR não é gravável; auto-update desativado."
  fi
fi

echo "yt-dlp $(yt-dlp --version 2>/dev/null || echo 'não encontrado')"

# Cookies (COOKIES_PATH / COOKIES_BASE64 / COOKIES_TXT) são tratados pela aplicação — ver src/config.ts.
exec "$@"
