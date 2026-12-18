# Gateway ERP do laboratório M141

O processo `node erp-clone-gateway.cjs` usa Node.js 24, as dependências de
`functions/` e o driver opcional `oracledb` 6.10.0 em modo Thick com Oracle
Client 19c. O driver e as bibliotecas nativas precisam estar disponíveis no
ambiente do laboratório. Nenhum arquivo de credencial faz parte da aplicação.

| Variável | Vinculação obrigatória |
| --- | --- |
| `ERP_GATEWAY_PROJECT` | `chamae-delivery-staging` |
| `ERP_GATEWAY_AUDIENCE` | Origem HTTPS privada `.run.app`; o mesmo valor é a audiência do token e a origem configurada no transporte |
| `ERP_GATEWAY_CLONE_ID`, `ERP_GATEWAY_IDENTITY_SHA256`, `ERP_GATEWAY_STORE_ID` | Identidade e loja da política de laboratório |
| `ERP_GATEWAY_CALLER_EMAIL`, `ERP_GATEWAY_CALLER_SUBJECT` | E-mail e subject numérico da conta de serviço invocadora |
| `ERP_GATEWAY_NOT_BEFORE_UTC`, `ERP_GATEWAY_NOT_AFTER_UTC` | Janela autorizada em UTC no formato ISO 8601 |
| `ERP_GATEWAY_ORACLE_CONNECT_STRING` | Listener encaminhado em loopback no formato `127.0.0.1:porta/servico` |
| `ERP_GATEWAY_ORACLE_PASSWORD` | Credencial de `CHAMAE_RUNTIME`, entregue de forma privada |
| `ERP_GATEWAY_ORACLE_CLIENT_DIR` | Diretório do Oracle Client quando o sistema não resolve as bibliotecas por padrão |
| `PORT` | Porta HTTP interna, padrão 8080 |

O proxy privado deve preservar o host HTTPS original. O gateway exige token
Google do único invocador configurado. O Oracle é alcançado só pelo
encaminhamento aprovado para o clone. A conta `CHAMAE_RUNTIME` precisa
consultar `SYS.V_$DATABASE` para atestar o DBID 3132673569 a cada conexão e
executar `CHAMAE_OWNER.CB3_STOCK_API` exclusivamente no clone. Valide o
Oracle Net e os timeouts com a equipe interna do laboratório antes da primeira
janela. Uma resposta incerta exige consultar `read-event` com o mesmo ID
antes de repetir `execute`.

Verificação local sem credencial ou alterações no Oracle

`node --test test/erp-clone-gateway.spec.js`
