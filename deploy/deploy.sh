#!/usr/bin/env bash
# Publica um commit na VM. Chamado pela esteira (GitHub Actions -> SSM Run Command), como root:
#   bash /opt/apps/mp3/repo/deploy/deploy.sh <sha>
#
# Reconstrói a imagem, espera o app ficar saudável e, se não ficar, volta para o último commit
# que funcionou (guardado em /opt/apps/mp3/.deployed-sha).
set -euo pipefail

APP_DIR=/opt/apps/mp3
REPO="$APP_DIR/repo"
STATE="$APP_DIR/.deployed-sha"
CONTAINER=mp3-app
# -p fixa o projeto mesmo num rollback para um commit antigo, cujo compose não tinha "name:".
# Sem isso o projeto seria "deploy", o mesmo do BTC, e o --remove-orphans apagaria os containers dele.
PROJECT=mp3
COMPOSE=(docker compose -p "$PROJECT" -f "$REPO/deploy/compose.yml")
TARGET="${1:?informe o commit a publicar}"
PREV="$(cat "$STATE" 2>/dev/null || true)"

# Só aceita um SHA completo: o argumento chega pela esteira e não pode virar opção do git nem comando.
SHA_RE='^[0-9a-f]{40}$'
if ! [[ "$TARGET" =~ $SHA_RE ]]; then
  echo "==> ERRO: commit inválido (esperado SHA de 40 caracteres hexadecimais)" >&2
  exit 2
fi
if [ -n "$PREV" ] && ! [[ "$PREV" =~ $SHA_RE ]]; then
  echo "==> Aviso: $STATE com conteúdo inválido; rollback desativado" >&2
  PREV=""
fi

# O build da imagem pode demorar; dá mais tempo que o BTC para ficar saudável (até 4 min).
wait_healthy() {
  local status
  for _ in $(seq 1 80); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo ausente)"
    if [ "$status" = "healthy" ]; then return 0; fi
    if [ "$status" = "unhealthy" ]; then return 1; fi
    sleep 3
  done
  return 1
}

# Migração: o mp3-app criado pelas versões antigas pertence ao projeto "deploy" (o do BTC).
# Remove-o para ser recriado no projeto certo; o BTC não é tocado.
migrate_project() {
  local owner
  owner="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$CONTAINER" 2>/dev/null || true)"
  if [ -n "$owner" ] && [ "$owner" != "$PROJECT" ]; then
    echo "==> Movendo $CONTAINER do projeto '$owner' para '$PROJECT'"
    docker rm -f "$CONTAINER" > /dev/null
  fi
}

publish() {
  git -C "$REPO" fetch --quiet origin
  git -C "$REPO" checkout --quiet --force "$1" --
  migrate_project
  "${COMPOSE[@]}" up -d --build --remove-orphans
}

echo "==> Publicando $TARGET (anterior: ${PREV:-nenhum})"
publish "$TARGET"

# Opcional (DEPLOY_SMOKE_TEST=true): extrai um vídeo de verdade pelo proxy configurado.
# Pega yt-dlp quebrado, proxy bloqueado ou credencial errada antes de dar o deploy por bom.
# Lido do ambiente ou do .env do app (DEPLOY_SMOKE_TEST=true).
smoke_ok() {
  local enabled="${DEPLOY_SMOKE_TEST:-$(sed -n 's/^DEPLOY_SMOKE_TEST=//p' "$APP_DIR/.env" 2>/dev/null | tail -1)}"
  [ "$enabled" = "true" ] || return 0
  echo "==> Teste de fumaça do yt-dlp"
  docker exec "$CONTAINER" node dist/smoke.js
}

if wait_healthy && smoke_ok; then
  echo "$TARGET" > "$STATE"
  docker image prune -f > /dev/null
  echo "==> OK: $TARGET no ar"
  exit 0
fi

# Só as últimas linhas: a saída volta para o GitHub Actions (log visível a quem tem acesso ao repositório).
echo "==> ERRO: o app não ficou saudável (ou o teste de fumaça falhou). Últimas linhas do log:"
docker logs "$CONTAINER" --tail 20 2>&1 | sed -E 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^[:space:]/@]+@#\1***@#g' || true

if [ -n "$PREV" ] && [ "$PREV" != "$TARGET" ]; then
  echo "==> Revertendo para $PREV"
  publish "$PREV"
  if wait_healthy; then echo "==> Revertido para $PREV"; else echo "==> ATENÇÃO: o rollback também não ficou saudável"; fi
fi
exit 1
