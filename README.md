# Desligamento pelo Authentik para o Mailflare

A cada 5 minutos lê os usuários do Authentik e suspende, no Mailflare, a conta vinculada de quem foi desativado lá. Barra
senha, SSO, senhas de app, IMAP, envio e chaves de API; nada é apagado. Se a pessoa volta no Authentik, a conta volta.

Estado: em teste sobre o Mailflare 0.6.5; não está em produção. Decisão: `produzza-mkt/devops`,
`docs/decisoes/0011-desligamento-consulta-o-authentik.md`.

## Configurar
Só funciona com o SSO ligado (`COWORKINC_OIDC_*`) e o provedor do Authentik no modo padrão de `sub` ("hashed user ID").

| Env | Para quê |
|---|---|
| `AUTHENTIK_URL` | Endereço do Authentik, sem `/application/...`. `https` obrigatório |
| `AUTHENTIK_API_TOKEN` | Token de uma conta de serviço que só tem a permissão global de ver usuários (`view_user`) |
| `AUTHENTIK_REQUIRED_GROUP` | Opcional. Quem sai deste grupo também é suspenso. Só conta participação direta: quem está num subgrupo aparece como fora |
| `AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR` | Opcional, padrão 5. O resto espera a hora seguinte |

Sem `AUTHENTIK_URL` e `AUTHENTIK_API_TOKEN` o plugin não faz nada. Com só uma das duas, a rotina falha e avisa no log.

## Quando suspende
| No Authentik | O que acontece |
|---|---|
| Usuário desativado | Suspende na primeira rodada |
| Usuário apagado | Suspende na segunda leitura seguida (ao menos 4 minutos depois), com a trava abaixo |
| Fora do grupo exigido | Suspende na primeira rodada, com a trava abaixo |
| API fora do ar, recusa ou lista incompleta | Ninguém é suspenso; o erro vai para o log |

**Trava:** ausência e falta de grupo também podem ser token sem permissão ou nome de grupo errado. Só suspendem se houver
outra conta vinculada em ordem e se não atingirem mais da metade das contas ativas. Senão, ficam como estão, o log avisa e
cada conta entra uma vez na auditoria (`auth.authentik_held`): se a pessoa saiu mesmo, um admin suspende à mão. Numa base
pequena ou numa saída em lote isso é esperado; desativar no Authentik, em vez de apagar, não passa pela trava.

Quem desvincula o SSO continua acompanhado pela última identidade vista. Trocar o emissor também não solta ninguém: a conta
antiga segue valendo se o Authentik ainda conhece a pessoa.

## Limites
- Demora até 5 minutos.
- Conta que nunca teve vínculo com o SSO e admin primário não são alcançados: suspender à mão.
- Reativar à mão alguém que segue desativado no Authentik não dura: a próxima rodada suspende de novo.
- Conta que este plugin suspendeu volta quando a pessoa volta no Authentik, mesmo que um admin também a quisesse suspensa (o Mailflare
  não registra isso numa conta já suspensa). Para manter fora, deixar a pessoa desativada no Authentik.
- Sem assento livre na licença, a volta espera e o log avisa.

No log de auditoria: `auth.authentik_suspended` (com o motivo), `auth.authentik_restored` e `auth.authentik_held`.

## Testar
Clonar em `packages/plugin-app-authentik` do `produzza-mkt/mailflare` (branch `feature/base-plugins-0.6.5`) e, na raiz do
Mailflare:

    npm run db:bundle
    node --test packages/plugin-app-authentik/tests/*.test.mjs

Depois do build, com `app-imap` e `app-import-api` no lugar: `node packages/plugin-app-authentik/e2e/login.mjs` faz o caminho
inteiro num navegador (conta importada, SSO, senha de app, IMAP, desligamento e volta). Usa o Chromium do Playwright;
`E2E_BROWSER_CHANNEL=chrome` usa o Chrome instalado.

Licença: AGPL-3.0, como o Mailflare.
