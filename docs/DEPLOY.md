# Deploy

## Onde hospedar

O app precisa de **processo Node rodando continuamente**, **disco temporário** (para os MP3/ZIP) e dos binários **yt-dlp + ffmpeg + deno**. Por isso:

- ✅ Funciona: qualquer host que rode o `Dockerfile` — Render, Railway, Fly.io, Koyeb, uma VPS (Hetzner, DigitalOcean, Oracle Free Tier) com Docker.
- ❌ Não funciona: Vercel, Netlify, Cloudflare Pages e outras plataformas serverless (sem binários externos, timeouts curtos, sem SSE longo).

Com uma réplica só. Jobs, progresso e rate limit ficam em memória.

## Produção: VM da AWS + Cloudflare (junto do Dashboard BTC)

O app roda na mesma EC2 do Dashboard BTC (`apps-server`, sa-east-1), no mesmo modelo:

```
navegador ─► Cloudflare (público, sem login) ─► Tunnel apps-server ─► cloudflared ─► mp3-app:3000
                                                                 (rede Docker apps-net)
push na main ─► GitHub Actions (CI) ─► OIDC ─► SSM Run Command ─► deploy/deploy.sh na VM
```

Nenhuma porta da VM fica aberta. O endereço fica num subdomínio próprio, por exemplo `mp3.<domínio>`, e é **público**: diferente do BTC, não passa pelo Cloudflare Access.

| Arquivo | Para quê |
|---|---|
| `deploy/compose.yml` | Container `mp3-app` na rede `apps-net`, com limite de memória e CPU |
| `deploy/deploy.sh` | Publica um commit, espera ficar saudável e reverte se não ficar |
| `deploy/env.production.example` | Modelo do `/opt/apps/mp3/.env` |
| `.github/workflows/ci-cd.yml` | CI em todo push; deploy via SSM em push na `main` |

### 1. Preparar a VM (uma vez)

No Session Manager da `apps-server`, como root (`sudo -i`). O repositório é público, então não precisa de chave de acesso:

```bash
git clone https://github.com/VictorMGoulart/mp3-downloader.git /opt/apps/mp3/repo
mkdir -p /opt/apps/mp3/data && chown 10001:10001 /opt/apps/mp3/data
cp /opt/apps/mp3/repo/deploy/env.production.example /opt/apps/mp3/.env && chmod 600 /opt/apps/mp3/.env
docker network inspect apps-net >/dev/null && echo "apps-net ok"
```

### 2. Primeiro build e teste do YouTube (antes de publicar)

```bash
cd /opt/apps/mp3/repo
docker compose -f deploy/compose.yml up -d --build      # 5 a 10 min na primeira vez
docker compose -f deploy/compose.yml ps                 # mp3-app (healthy) e mp3-bgutil
curl -s http://127.0.0.1:3001/api/status; echo
# O YouTube aceita a saída configurada (proxy do .env, ou o IP da AWS sem proxy)?
# Precisa imprimir "[smoke] OK", não "bloqueio: ...".
docker exec mp3-app node dist/smoke.js
free -m && df -h /
```

Se aparecer o erro de bot, configure proxy (seção [Proxy](#proxy)) ou cookies no `/opt/apps/mp3/.env` e rode `docker compose -f deploy/compose.yml up -d --force-recreate`.

Para abrir o app no seu PC antes do domínio, pelo túnel do Session Manager:

```bash
aws ssm start-session --region sa-east-1 --target i-XXXX \
  --document-name AWS-StartPortForwardingSession --parameters "portNumber=3001,localPortNumber=3001"
# depois abra http://localhost:3001
```

### 3. Cloudflare: publicar o subdomínio

1. **Networks → Tunnels → `apps-server` → Public hostname → Add a public hostname**
   - Subdomain `mp3`, Domain o seu domínio, Type `HTTP`, URL `mp3-app:3000`
2. Abra `https://mp3.<domínio>`. O app abre direto, sem login.
3. Confira que **não** existe uma aplicação do Access cobrindo `mp3.<domínio>` (por exemplo, uma regra com curinga `*.<domínio>`). Se existir, o site vai pedir login.

O `cloudflared` que já roda na VM atende o novo subdomínio sem reiniciar.

**Proteções de um site público.** Qualquer pessoa pode usar o app, e ele roda na mesma VM do BTC. Por isso:
- **No app** (`/opt/apps/mp3/.env`): 20 buscas/downloads por visitante a cada 15 min, identificado pelo `CF-Connecting-IP`; 1 download por vez no servidor inteiro; nenhum download começa ou continua com menos de 3 GB livres no disco; o container fica limitado a 900 MB de memória e 1,5 CPU.
- **Na Cloudflare (opcional, plano Free):**
  - **Security → WAF → Rate limiting rules**: uma regra para `mp3.<domínio>` com caminho começando em `/api/`, por exemplo 30 requisições em 10 s por IP → Block. Barra abuso antes de chegar à VM.
  - **Security → Bots → Bot Fight Mode**: desafia robôs conhecidos.
- **Acompanhe** o uso de disco (`df -h /`), memória (`docker stats mp3-app`) e os logs (`docker logs mp3-app --tail 50`). Muitos downloads saindo do mesmo IP também aumentam a chance de o YouTube bloquear a VM.

### 4. Esteira (GitHub Actions → AWS)

O provedor OIDC do GitHub já existe na conta (criado para o BTC).

1. **IAM → Funções → Criar função → Identidade web**: provedor `token.actions.githubusercontent.com`, público `sts.amazonaws.com`, organização `VictorMGoulart`, repositório `mp3-downloader`. Sem permissões. Nome `github-deploy-mp3-downloader`.
2. **Relações de confiança**: o mesmo JSON da role do BTC, trocando o `sub` para `repo:VictorMGoulart/mp3-downloader:environment:production`.
3. **Política em linha** `deploy-apps-server`: a mesma da role do BTC (`ssm:SendCommand` só para a instância e o documento `AWS-RunShellScript`, mais `ssm:GetCommandInvocation`).
4. **GitHub → Settings → Environments → `production`** (criado na primeira execução da esteira):
   - Deployment branches: só `main`
   - **Required reviewers**: marque você mesmo. Assim nenhum deploy roda sem aprovação manual, mesmo que um token do GitHub vaze ou um workflow seja alterado. Sem custo em repositório público.
   - Variables: `AWS_ROLE_ARN` (`arn:aws:iam::<conta>:role/github-deploy-mp3-downloader`), `EC2_INSTANCE_ID` (o mesmo do BTC), `AWS_REGION` = `sa-east-1`
5. Primeiro deploy: **Actions → CI/CD → Run workflow**. Depois, todo push na `main` publica sozinho.

### Recursos da VM

A `t4g.small` (2 GB) é dividida com o BTC. O `deploy/compose.yml` limita o app a 900 MB e 1,5 CPU, e o `.env` de produção usa 1 download por vez com 2 faixas em paralelo. Se ficar apertado, suba a instância para `t4g.medium` (4 GB). Cada faixa ocupa cerca de 8 MB em disco até o ZIP ser descartado; acompanhe com `df -h /`.

## Passo a passo (Docker)

```bash
cp .env.example .env      # ajuste o que precisar
docker compose up -d --build
curl localhost:3000/api/status
```

Em PaaS, aponte para o `Dockerfile` do repositório e configure as variáveis no painel. O `NODE_ENV=production` já vem definido na imagem.

## Fazendo o yt-dlp funcionar no servidor

Em casa o yt-dlp funciona, mas em servidor de nuvem o YouTube costuma bloquear com *"Sign in to confirm you're not a bot"*. Em ordem de esforço:

1. **Mantenha o yt-dlp atualizado.** A imagem traz a versão fixada em `requirements.txt` (o Dependabot abre PR semanal quando sai outra). Com `YTDLP_AUTO_UPDATE=true`, o container instala uma versão mais nova em `/data/ytdlp` em segundo plano, no máximo uma vez a cada 24 h, sem reiniciar (a raiz do container é somente leitura). Log da última tentativa: `/opt/apps/mp3/data/ytdlp/last-update.log`.
2. **Runtime JS.** As versões atuais do yt-dlp precisam de um runtime JS para o YouTube. A imagem já traz o **deno** (versão fixada por digest).
3. **Cookies.** Exporte os cookies de uma conta **descartável** logada no YouTube (extensão "Get cookies.txt LOCALLY", formato Netscape) e configure **uma** das opções:
   - `COOKIES_BASE64`: `base64 -w0 cookies.txt` (Linux) ou `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cookies.txt"))` (PowerShell). É a opção mais prática em PaaS.
   - `COOKIES_PATH`: monte o arquivo como volume (veja o `docker-compose.yml`).
   - `COOKIES_TXT`: conteúdo bruto, aceitando `\n` literal.

   Os cookies expiram; quando voltar o erro de bot, exporte de novo.
4. **PO token.** O `deploy/compose.yml` sobe o serviço `bgutil` (gera PO tokens automaticamente) e a imagem já traz o plugin; nada a configurar. Fora do compose, defina `YTDLP_POT_PROVIDER_URL` ou, em último caso, um token manual em `YTDLP_PO_TOKEN` ([guia do yt-dlp](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide)).
5. **Proxy.** IPs de datacenter (AWS, GCP, Azure) são os mais bloqueados. Veja a seção [Proxy](#proxy) abaixo.
6. **Reduza o volume.** `YTDLP_TOPIC_LOOKUP=false` elimina a busca detalhada das faixas selecionadas; `YTDLP_SLEEP_BETWEEN_MS=2000` espaça os downloads; `YTDLP_EXTRA_ARGS=--sleep-requests 1` espaça as requisições.

Fora de produção, o `GET /api/status` mostra a versão do yt-dlp e se há cookies configurados (em produção esses campos são omitidos; use `docker exec mp3-app yt-dlp --version`). O estado dos proxies aparece sempre (em produção, só contagens). O frontend exibe uma mensagem clara quando o YouTube bloqueia.

## Proxy

Com o IP da AWS o YouTube responde *"Sign in to confirm you're not a bot"* em boa parte das requisições. A solução é sair por um IP "de gente": proxy **ISP/estático** ou **residencial**. Proxies de datacenter (os baratos, "ilimitados") têm o mesmo problema da AWS.

### Qual escolher

| Opção | Custo típico | Quando usar |
| --- | --- | --- |
| **ISP / IP estático** (recomendado) | ~US$ 1–3 por IP/mês, tráfego geralmente incluso | Pouco uso (você e amigos). 2–3 IPs dão rodízio e redundância. |
| **Residencial por GB** com sessão sticky | ~US$ 4–8 por GB · ~6 MB por faixa (≈ US$ 0,03–0,05/faixa) | Uso irregular, ou quando os IPs estáticos começarem a ser bloqueados. |
| **Sua conexão de casa** via Tailscale | Grátis | Teste/uso pessoal. Depende do PC de casa ligado e do upload da sua internet. |

Conta aproximada por faixa: ~1 MB de extração (páginas, player, metadados) + 3–6 MB de áudio. O app baixa só o formato de áudio (`-f bestaudio…`, opus 251 / m4a 140), nunca vídeo, e guarda o código do player em `YTDLP_CACHE_DIR` para não baixá-lo a cada faixa.

### Configuração

```env
# Vários proxies fixos (ISP) — viram um pool com rodízio
YTDLP_PROXIES=http://user:senha@ip1:porta,http://user:senha@ip2:porta
# ou um por linha num arquivo (# comenta)
YTDLP_PROXIES_FILE=/run/secrets/proxies.txt

# Residencial com sessão sticky: {session} é trocado por um ID aleatório; cada ID = um IP fixo.
# O formato do usuário varia por provedor; procure por "sticky session" na documentação dele.
YTDLP_PROXY_SESSION_TEMPLATE=http://customer-USER-session-{session}-sesstime-30:SENHA@gate.exemplo.com:7777
```

`YTDLP_PROXY` (um proxy só) continua funcionando. Use **HTTP/HTTPS**: a consulta ao YouTube Music (`YTMUSIC_FALLBACK`) não aceita SOCKS, e o app recusa iniciar com SOCKS e o fallback ligado.

**Por que sticky:** o link do áudio (googlevideo) que o YouTube entrega vale só para o IP que fez a extração. O app usa o mesmo proxy/sessão do começo ao fim de cada tentativa e só troca de IP **entre** tentativas e entre faixas. Proxy "rotativo a cada requisição" causa 403.

**Credenciais:** o endereço do proxy (e um `YTDLP_PO_TOKEN` manual) vai para um arquivo de config do yt-dlp com permissão 0600 numa pasta privada (`--config-locations`), nunca na linha de comando (visível no `ps`), e aparece mascarado (`http://***:***@host`) em logs e no `/api/status`.

### Como o pool se comporta

- Cada tentativa pega o proxy menos usado recentemente. Falhas de bloqueio, 403, 429 ou do proxy contam contra ele; após `PROXY_FAILS_TO_OPEN` (3) seguidas — ou um 429 — ele sai de uso por `PROXY_COOLDOWN_MIN` (5) minutos, dobrando a cada reincidência até 60. Depois volta em teste: uma tentativa ok o reabilita.
- Com template de sessão, um bloqueio troca o ID de sessão (= novo IP) na hora.
- Se todos estiverem de molho, o app usa o que volta primeiro (nunca sai direto pelo IP da AWS).
- `YTDLP_PROXY_HEALTHCHECK` (padrão: ligado quando há proxy) testa cada proxy HTTP(S) a cada 2 min em `https://www.youtube.com/generate_204`.
- Erros da playlist ou de um lote de metadados barrados por bloqueio/proxy são repetidos uma vez por outro proxy.

### O que cada erro significa (e o que o app faz)

| Erro do yt-dlp | Tipo | Ação |
| --- | --- | --- |
| `Sign in to confirm you're not a bot`, `LOGIN_REQUIRED` | bloqueio | Troca de proxy (até `PROXY_MAX_SWAPS` por faixa, sem gastar tentativa). |
| `HTTP Error 429`, `This content isn't available, try again later` | limite | Proxy de molho; espera 5–15 s e troca. |
| `HTTP Error 403`, `unable to download video data` | 403 | Repete uma vez no mesmo proxy (extração nova); depois troca. |
| `Unable to connect to proxy`, `407`, `Tunnel connection failed`, `Connection refused` | proxy | Marca o proxy como ruim e troca — o vídeo não é culpado. Confira host/porta/senha. |
| `n challenge`, `Signature extraction failed`, `No supported JavaScript runtime`, `Requested format is not available` | extrator | Uma tentativa com o cliente padrão. Persistindo: **atualize o yt-dlp** (reinicie o container). |
| `PO Token`, `bgutil` | PO token | Uma tentativa com `player_client=android_vr`. Verifique se o `mp3-bgutil` está no ar. |
| `timed out`, `Connection reset`, `IncompleteRead`, `HTTP Error 5xx` | rede | Repete no mesmo proxy com espera de 2/4/8 s. |
| `Sign in to confirm your age` | idade | Desiste (exige conta logada). |
| `Private video`, `Video unavailable`, bloqueio por país | indisponível | Procura a versão equivalente no YouTube Music. |

### Testando

```bash
# Extrai um vídeo com a configuração real do app (proxy do pool, PO token, cookies)
docker exec mp3-app node dist/smoke.js
```

Com `DEPLOY_SMOKE_TEST=true` no `.env`, o `deploy/deploy.sh` roda esse teste depois do health check e volta à versão anterior se ele falhar.

### Grátis: sua conexão de casa como proxy (Tailscale)

1. Instale o [Tailscale](https://tailscale.com) no PC de casa (ou num Raspberry Pi) e na VM, na mesma conta.
2. No PC de casa, rode um proxy HTTP ouvindo **só** no IP do Tailscale (`100.x.y.z`), ex.: `tinyproxy` com `Listen 100.x.y.z` e `Allow 100.64.0.0/10`.
3. Na VM: `YTDLP_PROXY=http://100.x.y.z:8888`. O container sai pela VM, que alcança o Tailscale.

Limitações: depende do PC ligado e do upload da sua internet; todo download sai do seu IP de casa (se ele for bloqueado, afeta seu uso pessoal do YouTube).

### Expectativa realista

Com proxy ISP/residencial bom + bgutil + yt-dlp atualizado, espere **~95–99%** das faixas baixando de primeira ou após uma troca de proxy. As falhas restantes costumam ser vídeos com restrição de idade, bloqueados por região ou uma mudança recente do YouTube ainda não corrigida no yt-dlp (que costuma sair em horas ou dias).

## Site público: limites

Os padrões em produção já limitam abuso:

| Variável | Produção | O que faz |
| --- | --- | --- |
| `RATE_LIMIT_MAX` | 20 / 15 min | Buscas e downloads por IP (IPv6 agrupado por /64) |
| (derivado) | 10 × `RATE_LIMIT_MAX` | Pedidos de busca detalhada (`/api/metadata`, até 25 faixas já listadas cada) por IP |
| `DAILY_TRACK_QUOTA_PER_IP` | 300 | Faixas por IP a cada 24 h (protege o saldo do proxy) |
| `MAX_VIDEO_DURATION_SECONDS` | 1200 | Recusa faixas acima de 20 min (mixes de horas) |
| `MAX_TRACKS_PER_JOB` / `MAX_PLAYLIST_ITEMS` | 200 / 500 (no `.env` de produção) | Tamanho de um download / de uma playlist |
| `ABANDONED_JOB_MINUTES` | 10 | Cancela o download se a aba foi fechada |
| `MAX_SSE_CLIENTS_PER_JOB` / `_PER_IP` | 3 / 10 | Conexões de progresso abertas |
| `TURNSTILE_SECRET_KEY` | vazio | Anti-robô da Cloudflare (opcional, ver abaixo) |
| `MAX_QUEUED_JOBS` | 10 | Downloads além de `MAX_CONCURRENT_JOBS` esperam numa fila; com ela cheia, 503 com `Retry-After` |

Playlists grandes ocupam disco proporcional (~8 MB por faixa) até o ZIP ser descartado. Os ZIPs expiram após `JOB_TTL_MINUTES` sem uso. Ajuste conforme a máquina.

Métricas agregadas ficam em `GET /metrics` (formato Prometheus) e cada etapa gera uma linha de log JSON.

Atrás de proxy reverso (padrão em PaaS), `TRUST_PROXY=true` (padrão em produção) garante que o rate limit use o IP real do visitante.

O servidor também envia CSP, `Permissions-Policy`, COOP e HSTS; erros internos voltam só com uma mensagem genérica e um `requestId` (o detalhe fica no `docker logs`), e usuário/senha do proxy são mascarados em logs e mensagens.

## Hardening manual (AWS/Cloudflare)

Passos que dependem de acesso à conta e **não** são feitos pela esteira. Faça uma vez, na ordem que preferir:

1. **IMDSv2 obrigatório** (feito): `HttpTokens=required`. O **hop limit continua 2**: o BTC (`btc-app` lê a chave mestra no SSM e `btc-litestream` faz backup no S3) usa a role da VM de dentro dos containers, e com hop limit 1 os dois parariam. Só baixe para 1 se o BTC passar a ter credenciais próprias.
2. **Metadata bloqueado só para o mp3** (feito): o serviço `mp3-imds-block` (systemd, roda depois do Docker) executa `/usr/local/sbin/mp3-imds-block`, que insere em `DOCKER-USER` um `DROP` para `169.254.169.254` vindo da bridge `br-mp3pot` (rede `pot` do `deploy/compose.yml`) e das demais redes do projeto `mp3`. O `mp3-app` sai para a internet por essa rede (`gw_priority: 1`), então nem ele nem o `bgutil` alcançam o metadata; o BTC, que está em outras bridges, não é afetado. Conferir: `iptables -S DOCKER-USER`.
3. **`hidepid=2` no /proc** do host (feito): montado com `hidepid=2` e gravado no `/etc/fstab` (`proc /proc proc defaults,nosuid,nodev,noexec,hidepid=2 0 0`; cópia anterior em `/etc/fstab.bak-hidepid`). Evita que um usuário/processo veja a linha de comando (com a URL do proxy) dos outros. Desfazer: `mount -o remount,hidepid=0 /proc` e remover a linha.
4. **Rede Docker separada** para o mp3: crie `docker network create mp3-net`, conecte o cloudflared a ela (`docker network connect mp3-net <cloudflared>`) e troque `apps-net` por `mp3-net` no `deploy/compose.yml`. Assim o app não fala com o BTC. Não foi feito automaticamente porque o cloudflared pertence ao projeto do BTC: mudar a rede dele por aqui poderia derrubar o outro site.
5. **Cloudflare WAF → Rate limiting rule** para o subdomínio: por exemplo, `POST /api/download` e `/api/playlist` com mais de 30 req/min por IP → Block 10 min. Barra o abuso antes de chegar à VM (o plano grátis tem 1 regra).
6. **Turnstile**: Cloudflare → Turnstile → Add site (modo *Managed*, domínio do subdomínio). Guarde `TURNSTILE_SITE_KEY` e `TURNSTILE_SECRET_KEY` no `.env` **só depois** que o front exibir o widget (enquanto não exibir, todo download seria recusado).
7. **Teto de gastos no provedor de proxy**: configure limite mensal de GB/valor e alerta por e-mail. A cota diária por IP limita cada visitante, mas não o total.
8. **Relação de confiança OIDC**: confira em IAM → Roles → `github-deploy-mp3-downloader` → Trust relationships que a condição é `StringEquals` em `token.actions.githubusercontent.com:sub` = `repo:VictorMGoulart/mp3-downloader:environment:production` (sem `*`) e `aud` = `sts.amazonaws.com`.

## Aviso

Baixar conteúdo do YouTube pode violar os Termos de Serviço da plataforma e direitos autorais, dependendo do conteúdo e da jurisdição. Um site público aumenta essa exposição; avalie antes de abrir para terceiros.
