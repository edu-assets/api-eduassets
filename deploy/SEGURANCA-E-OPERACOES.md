# Runbook de segurança e recuperação

Descrevo aqui os controles que implementei no repositório da API. É um procedimento, não uma declaração de que alterei a VM de produção, o firewall, a conta Cloudflare ou o armazenamento externo.

## Acesso de Administradores e política de RFID

Contas Administradoras (`ADMINISTRADOR`) entram com login e senha. A API rejeita tanto o provisionamento de cartão RFID quanto o login por cartão para contas Administradoras; não existe fluxo de PIN para cartão de Administrador. Use o login normal por senha, que estabelece o cookie de sessão `HttpOnly` da API.

RFID é opcional e destinado somente a contas Editoras. Quando ativada em uma implantação local apropriada, a bridge aceita apenas upgrades de loopback, com origem de navegador explicitamente confiável, para `/ws/rfid?auth=cookie`. Ela envia um código de login opaco, de uso único e validade de 30 segundos; o JWT bruto e a identidade do usuário não são transmitidos pelo WebSocket. O template público do Nginx bloqueia os caminhos HTTP e WebSocket de RFID, e a bridge permanece desabilitada até ser explicitamente habilitada por configuração. Não exponha a bridge local diretamente à Internet.

## Restrição de origem no Cloudflare

Use `deploy/nginx/eduassets-api.conf.example` como ponto de partida para o virtual host da API. Gere a allowlist do Cloudflare com `deploy/scripts/update-cloudflare-nginx-allowlist.sh`, instale o snippet no caminho incluído pelo template, configure hostname e certificado TLS e execute `nginx -t` antes de recarregar o Nginx.

A ACL do Nginx nega peers fora da allowlist. Se o requisito operacional for recusar a conexão TCP, em vez de retornar uma negação HTTP, aplique também as mesmas faixas de origem exclusivas do Cloudflare no firewall/security list da nuvem. Mantenha o container da API vinculado ao loopback e não confie em `X-Forwarded-For` enviado pelo cliente; o template o substitui pelo valor `CF-Connecting-IP` do Cloudflare. Deixei o template sem listener público na porta 80 de propósito.

## Backup PostgreSQL externo e criptografado

Execute o script de backup em um host operacional confiável com `pg_dump`, `age`, `rclone` e Python instalados. Mantenha segredos em arquivos protegidos ou no gerenciador de segredos do host; não os faça commit nem coloque a senha do banco na URL ou na linha de comando.

Prepare os valores no seu ambiente:

```bash
export DATABASE_URL='postgresql://eduassets@db-host:5432/eduassets' # sem senha na URL
export PGPASSFILE='/etc/eduassets/pgpass'                           # modo 0600
export AGE_RECIPIENT='age1...'                                      # destinatário público de criptografia
export RCLONE_DESTINATION='externo:eduassets/postgres'              # remote:path configurado no rclone
export BACKUP_DIR='/var/backups/eduassets'                          # diretório local privado
./deploy/scripts/backup-postgres.sh
```

`PGPASSFILE` deve ser um arquivo regular, legível e com modo `0600`, contendo uma linha compatível com host, porta, banco e usuário. O script cria um dump customizado, criptografa-o antes que saia do diretório temporário privado, grava localmente um arquivo `.dump.age` com modo `0600` e transfere somente o ciphertext pelo remote do rclone. O destinatário `age` é público; proteja a identidade privada correspondente separadamente do armazenamento dos backups. Configure as credenciais do rclone no arquivo protegido do host ou no gerenciador de segredos, nunca neste repositório.

Configure controles de acesso, retenção/versionamento e monitoramento do provedor externo de acordo com os objetivos de recuperação da organização. Um `rclone copyto` concluído comprova a transferência, não a configuração de retenção nem a recuperação da conta do provedor.

### Agendamento, retenção e monitoramento

- `scripts/run-scheduled-backup.sh` + `systemd/eduassets-backup.{service,timer}`: backup diário às 06:30 UTC, lendo `/etc/eduassets/backup.env` (modo `0600`; modelo em `systemd/backup.env.example`), seguido de `scripts/prune-backups.sh` (7 dias locais, 30 dias no remoto, nunca apaga se houver menos de 3 cópias recentes). `BACKUP_PING_URL` opcional para alerta por dead-man switch.
- `scripts/vm-health-check.sh` + `systemd/eduassets-healthcheck.{service,timer}`: a cada 5 minutos verifica disco, memória, saúde do container `api` (reinicia após 3 verificações `unhealthy` seguidas) e idade do backup local (limite 26 h). `HEALTH_PING_URL` opcional.
- `scripts/vm-health-check.sh` também alerta quando, desde a execução anterior, houve pelo menos 5 respostas HTTP 5xx representando 5% ou mais das requisições da API (lidas com `docker logs`, sem o tráfego de `/health` e `/ready`; limites `ERROR_5XX_MIN_COUNT` e `ERROR_5XX_MAX_PERCENT`) e quando o último deploy automático falhou.
- `scripts/public-uptime-check.sh` + `.github/workflows/uptime.yml`: verificação externa a cada 15 minutos de `/health`, app, landing page, documentação, validade TLS e `security.txt`. `/ready` (banco de dados) é verificado só a cada 2 horas, das 07:17 às 19:17 (horário de Brasília), de segunda a sábado, e em execuções manuais (`CHECK_READY`).
- Orçamento de compute do Neon: o banco é cobrado pelo tempo em que o compute fica ligado e só suspende depois de cerca de 5 minutos sem atividade. Verificações automáticas não podem consultar o banco o tempo todo. O healthcheck do container usa `/health`, que não acessa o banco. `/ready` fica restrito à validação do deploy (`scripts/auto-deploy.sh`) e à janela diurna do uptime. Aprendi isso em novembro de 2026: com `/ready` consultado a cada 30 s, o compute ficou ligado 100% do tempo e esgotei a cota mensal.
- `scripts/auto-deploy.sh` + `systemd/eduassets-deploy.{service,timer}`: deploy por pull a cada 5 minutos. Implanta o `origin/main` só quando os jobs `verify` e `production-smoke` passaram para o commit; faz backup e roda o serviço `migrate` apenas quando há migrations novas; reverte código e imagem se a API não ficar `healthy` em 180 s e não repete um commit que falhou (`/var/lib/eduassets-deploy/failed-sha`). Rollback não desfaz migrations. Configuração opcional em `/etc/eduassets/deploy.env` (modelo `systemd/deploy.env.example`).

Os passos de instalação na VM estão no Guia de Hospedagem central (§5.1, §5.2, §10 e §11).

## Exercício seguro de restauração

**Ensaio automatizado (recomendado):** rodo `scripts/verify-backup-restore.sh` na minha máquina, onde guardo a identidade `age` privada. O script baixa o backup mais recente via `rclone` (ou usa `BACKUP_FILE`), restaura em um PostgreSQL descartável em Docker ligado a `127.0.0.1`, confere `_prisma_migrations` e contagens de linhas e destrói tudo ao final. Não se conecta à produção. Exemplo: `AGE_IDENTITY=~/.config/eduassets/age-identity.txt RCLONE_SOURCE=r2:eduassets-postgres-backups bash deploy/scripts/verify-backup-restore.sh`.

**Restauração manual em banco vazio (procedimento abaixo):**

Restaure somente em um banco descartável, recém-criado e vazio. Primeiro transfira um backup criptografado e a identidade privada `age` por canais protegidos aprovados. Defina `DATABASE_URL` para uma URL sem senha do alvo vazio, use o `PGPASSFILE` protegido e configure `AGE_IDENTITY` para o arquivo de identidade privada com modo `0600`:

```bash
export DATABASE_URL='postgresql://eduassets@restore-host:5432/eduassets_restore'
export PGPASSFILE='/etc/eduassets/pgpass'
export AGE_IDENTITY='/etc/eduassets/age-identity.txt' # chave privada, modo 0600
export BACKUP_FILE='/secure-transfer/eduassets-YYYYMMDDTHHMMSSZ.dump.age'
export RESTORE_CONFIRM='RESTORE_TO_EMPTY_DATABASE'
./deploy/scripts/restore-postgres-empty-db.sh
```

O script descriptografa em um diretório temporário privado, recusa continuar se o alvo contiver relações de usuário e executa `pg_restore --exit-on-error`. Verifique os dados restaurados e execute as verificações da aplicação antes de considerar a restauração utilizável. Nunca use essa confirmação em um banco de produção; a proteção de alvo vazio não substitui um ambiente de recuperação isolado. Prefira dados anonimizados nos exercícios sempre que houver dados pessoais.

## Registro de validação

- **2026-10-28, exercício local descartável:** apliquei as migrations a um banco PostgreSQL 16.15 de teste, recém-criado na minha máquina, e a suíte de integração da API passou (11 aprovados, 1 teste de Administrador previamente seedado ignorado por depender de ambiente). Incluí uma linha sintética de categoria em um dump customizado, criptografei com `age`, copiei por um destino local do rclone, restaurei em outro banco vazio e conferi pelo Prisma. Também testei a sintaxe do Nginx em uma instância local temporária, na qual um peer fora da allowlist recebeu HTTP 403.
- Nessa validação local testei os scripts em ambiente descartável; não validei hardware RFID nem configurei retenção ou monitoramento. O registro de produção abaixo é separado.
- **2026-10-28, produção:** publiquei o commit `14b0716110750857daa27d0e979e3bec574e39e0`, apliquei a migration `20261028173000_user_management_audit` e reiniciei a API com a imagem `eduassets-backend:14b071611075`. Criei um dump do Neon PostgreSQL 18.6 com `pg_dump` 18.6, criptografei com `age` usando o destinatário público e transferi para o R2 via `rclone`; o objeto de 328366 bytes apareceu na listagem. O primeiro envio retornou HTTP 501 e a repetição automática teve sucesso. `/health` e `/ready` responderam com sucesso no loopback e no domínio público. Na leitura imediata, o Compose ainda mostrava `health: starting`; não registrei o estado `healthy` depois.
- Esse registro comprova um backup manual e as verificações HTTP que fiz. Naquela data não restaurei o objeto de produção, não configurei agendamento, retenção automática nem monitoramento contínuo, não alterei firewall ou origem e não testei o hardware RFID. A identidade privada `age` deve permanecer fora da VM e do bucket.
