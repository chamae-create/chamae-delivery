# M141 · Pit Stop V8

## Antes da sessão

- Use o Oracle Client Thick de 64 bits, a conta restrita `CHAMAE_RUNTIME` e um encaminhamento TCP de loopback vinculado ao clone DBID `3132673569`. O pacote `CHAMAE_OWNER.CB3_STOCK_API` precisa estar instalado no clone. A conta precisa consultar `SYS.V_$DATABASE` e executar o pacote no clone.
- Reserve uma janela explícita. Registre em arquivo privado as variáveis da [configuração do gateway](erp-clone-gateway.md), exceto a senha e o token. A audiência deve ser a origem `.run.app` privada já autorizada. O processo local escuta em loopback. A rota privada precisa chegar a esse processo e preservar o host original.
- Use um evento **já aplicado com sucesso** obtido do histórico M141, com o comando original em JSON no formato de `erp-v03/contract.cjs`. Para um histórico vazio, use primeiro os casos controlados de `tool/mission141-2026-12-09/final-qualification-20261211/prepare-real-copy-cases.cjs` com a prova da cópia e autorização do clone. A sonda bloqueia `execute` se `read-event` não localizar um ACK final bem-sucedido.

Para preparar os casos do clone sem executá-los, use a prova da cópia revisada e uma pasta inédita.

```powershell
Set-Location C:\Users\DELL\chamae_delivery
$proof = Read-Host 'JSON da cópia M141 revisada'
$cases = Join-Path ([IO.Path]::GetTempPath()) ('m141-cases-' + [guid]::NewGuid().ToString('N'))
node .\tool\mission141-2026-12-09\final-qualification-20261211\prepare-real-copy-cases.cjs "$proof" "$cases"
if ($LASTEXITCODE -ne 0) { throw 'Prova da cópia recusada' }
```

A execução dos SQL gerados exige a sessão autorizada do clone e a verificação das precondições do manifesto.

## Subir e verificar o gateway

Terminal 1 em PowerShell. A senha é solicitada em memória. Informe o caminho absoluto do arquivo privado com as variáveis do gateway.

```powershell
Set-Location C:\Users\DELL\chamae_delivery\functions
npm ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Falha na instalação local' }
$gatewayEnv = Read-Host 'Caminho do arquivo privado gateway.env'
$secret = Read-Host 'Senha CHAMAE_RUNTIME do clone' -AsSecureString
$env:ERP_GATEWAY_ORACLE_PASSWORD = [PSCredential]::new('CHAMAE_RUNTIME', $secret).GetNetworkCredential().Password
try { node --env-file="$gatewayEnv" .\erp-clone-gateway.cjs }
finally { Remove-Item Env:ERP_GATEWAY_ORACLE_PASSWORD -ErrorAction SilentlyContinue }
```

Terminal 2. Use um ID token Google vigente do invocador autorizado para a audiência do gateway. A segunda chamada exige um recibo final e verifica replay sem novo efeito.

```powershell
Set-Location C:\Users\DELL\chamae_delivery\functions
$gatewayEnv = Read-Host 'Caminho do mesmo gateway.env'
$event = Read-Host 'Caminho do JSON do comando já aplicado no M141'
$secret = Read-Host 'ID token Google do invocador' -AsSecureString
$env:M141_PROBE_ID_TOKEN = [PSCredential]::new('gateway', $secret).GetNetworkCredential().Password
try {
  node --env-file="$gatewayEnv" .\docs\m141-lab.cjs probe "$event"
  if ($LASTEXITCODE -ne 0) { throw 'read-event reprovado' }
  node --env-file="$gatewayEnv" .\docs\m141-lab.cjs probe "$event" --replay
  if ($LASTEXITCODE -ne 0) { throw 'execute_command replay reprovado' }
}
finally { Remove-Item Env:M141_PROBE_ID_TOKEN -ErrorAction SilentlyContinue }
```

Exija `M141_ORACLE_DBID_VERIFIED 3132673569` no Terminal 1, `M141_READ_EVENT_OK` com resultado bem-sucedido e `M141_EXECUTE_REPLAY_OK`. Se houver timeout, consulte o mesmo evento antes de qualquer nova execução.

## Gerar o artefato A5 local

Prepare um JSON privado com a aprovação interna e os campos de `grancheff-staging-policy.js`. Use `schemaVersion:1`, `enabled:true`, `projectId:"chamae-delivery-staging"`, `region:"southamerica-east1"`, `mode:"observation-only"` e `commercialRelease:false`. Informe `storeId`, `sourceId`, `authorizationReference`, `serviceName`, `audience`, `machineEmail`, `machineSubject`, `runtimeServiceAccount`, `maxReadAgeMs`, `notBeforeUtc` e `notAfterUtc` conforme a autorização. Preencha `cohort` com os IDs Firestore conferidos internamente e as seguintes identidades de origem.

| Código | Nome Oracle | GTIN |
| --- | --- | --- |
| 452 | GUARANA ANTARCTICA LT 350ML | 7891991000826 |
| 916 | PEPSI LT 350ML | 7892840800079 |
| 945 | PEPSI BLACK LT 350ML | 7892840813505 |

```powershell
Set-Location C:\Users\DELL\chamae_delivery\functions
$metadata = Read-Host 'JSON dos metadados A5 aprovados'
$a1 = Read-Host 'JSON A1 original'
$expectedSha = (Read-Host 'SHA-256 independente do checkpoint A1').Trim().ToLowerInvariant()
$outDir = Join-Path ([IO.Path]::GetTempPath()) ('m141-a5-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $outDir | Out-Null
node .\docs\m141-lab.cjs a5 "$metadata" "$a1" "$expectedSha" (Join-Path $outDir 'grancheff-staging-approved.json')
if ($LASTEXITCODE -ne 0) { throw 'Artefato A5 recusado' }
Get-FileHash -Algorithm SHA256 (Join-Path $outDir 'grancheff-staging-approved.json')
```

A geração é exclusiva e local. O artefato valida a evidência e a coorte, e por si só não ativa qualquer revisão remota.

## Primeiro pedido do app

O teste integral requer uma revisão **já publicada e autorizada em STAGING** que contenha os handlers ERP, um endpoint privado roteado até o gateway, a evidência M141 de concorrência aprovada, preços e unidades qualificados e um fluxo PIX de teste sem cobrança real. Use os documentos `erpCommercialPolicies/current`, `erpEvidence`, `erpPriceSources` e a observação com recibo fresco conforme `erp-commercial-runtime.js`. A proteção existente rejeita o projeto de produção. O fluxo controlado antigo usa estoque sintético em outra porta e não comprova esta rota Oracle.

Abra o Cliente e o Painel em dois terminais com os respectivos arquivos de definições **do STAGING**. Esses arquivos têm configurações públicas do app, sem credenciais do Oracle. Confira no bootstrap e na interface o projeto `chamae-delivery-staging` antes de autenticar.

```powershell
Set-Location C:\Users\DELL\chamae_delivery
$defines = Read-Host 'JSON de dart-defines STAGING do Cliente'
flutter run -d chrome --dart-define=CHAMAE_ENV=STAGING --dart-define-from-file="$defines"
```

```powershell
Set-Location C:\Users\DELL\chamae_admin
$defines = Read-Host 'JSON de dart-defines STAGING do Painel'
flutter run -d chrome --dart-define=CHAMAE_ENV=STAGING --dart-define-from-file="$defines"
```

1. Autentique um cliente de teste e um operador de STAGING. No app Cliente crie um único pedido em PIX sem divisão, com uma unidade de um SKU aprovado. Use somente o caminho de pagamento de teste autorizado.
2. Confira o mesmo ID em `orders`, `orderFinancials`, `erpOrderSagas`, `erpEventIntents` e no Kanban. Exija ACK de `RESERVE` antes da criação do PIX. Após confirmação de teste, confira o `COMMIT` com delta adicional zero e abertura para separação. O simulador genérico de estoque Firestore fica fora dessa homologação.
3. Se faltar revisão publicada, rota privada, política ou ambiente PIX de teste, registre NO-GO antes de criar pedido. Este runbook não publica código nem altera configurações remotas.

## Inspeção opcional de venda nativa

Abra `sqlplus -L /nolog`, conecte interativamente com a conta de análise no clone e execute o bloco. O erro de DBID encerra o SQL*Plus antes das consultas. A visibilidade de objetos depende das permissões da conta.

```sql
WHENEVER SQLERROR EXIT FAILURE ROLLBACK
SET TRANSACTION READ ONLY;
SELECT 1 / CASE WHEN DBID = 3132673569 THEN 1 ELSE 0 END AS M141_OK FROM SYS.V_$DATABASE;
SELECT OWNER, TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE, STATUS, R_OWNER, R_CONSTRAINT_NAME
FROM ALL_CONSTRAINTS WHERE OWNER = 'USGRANCHEFF' AND TABLE_NAME IN ('VENDA', 'VENDA_PRODUTO');
SELECT OWNER, NAME, TYPE, REFERENCED_OWNER, REFERENCED_NAME
FROM ALL_DEPENDENCIES
WHERE OWNER = 'USGRANCHEFF' AND TYPE = 'TRIGGER'
AND NAME IN (SELECT TRIGGER_NAME FROM ALL_TRIGGERS WHERE TABLE_OWNER = 'USGRANCHEFF'
  AND TABLE_NAME IN ('VENDA', 'VENDA_PRODUTO'));
SELECT OWNER, TRIGGER_NAME, TABLE_NAME, TRIGGERING_EVENT, STATUS
FROM ALL_TRIGGERS WHERE TABLE_OWNER = 'USGRANCHEFF' AND TABLE_NAME IN ('VENDA', 'VENDA_PRODUTO');
SELECT SEQUENCE_OWNER, SEQUENCE_NAME, INCREMENT_BY, CACHE_SIZE
FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER = 'USGRANCHEFF' ORDER BY SEQUENCE_NAME;
ROLLBACK;
EXIT SUCCESS
```

Identifique sequências relacionadas pelas dependências dos triggers. A listagem não consome `NEXTVAL`.
