# Limite de usuários (`MAX_USERS`)

Teto rígido, configurável por deploy, para o número total de usuários da instância AiHub.

## Configuração

Defina a variável de ambiente `MAX_USERS` no Deployment/Secret do Kubernetes:

```yaml
env:
  - name: MAX_USERS
    value: "100"
```

- Valor inteiro > 0 → limite ativo.
- Ausente, vazio, `0`, negativo ou não-numérico → **ilimitado** (padrão; deploys existentes não mudam).

## Comportamento ao atingir o limite

- **Registro local** (`/register`): retorna HTTP 403 com a mensagem
  "Limite de usuários do sistema foi atingido. Contate o administrador."
- **SSO** (Google, OpenID, SAML, LDAP): o login de um usuário **novo** é negado e
  registrado no log do servidor com o motivo `USER_LIMIT_REACHED`.
- **Usuários existentes**: login inalterado — a checagem só ocorre na criação.

## Notas

- O teto conta **todos** os usuários (não há exclusão de desativados).
- Em concorrência extrema, duas criações simultâneas no limite exato podem ultrapassar
  em 1 — tradeoff aceito para evitar lock/transação.
- Acesso restrito a técnicos de implantação; não há UI de administração para este valor.
