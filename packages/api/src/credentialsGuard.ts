/**
 * Travas do AI Hub sobre as credenciais do servidor (decisão 37 do merge v0.8.8).
 *
 * O LibreChat gera credenciais temporárias (`.env.temp`) quando CREDS_KEY, CREDS_IV,
 * JWT_SECRET ou JWT_REFRESH_SECRET faltam. Num deploy com várias réplicas (Kubernetes) isso
 * dá um valor diferente por pod: sessões que só valem na réplica que as emitiu e segredos
 * cifrados que as outras não abrem — e que somem no próximo restart. Por isso, em produção,
 * as quatro têm de vir do ambiente. O placeholder do nosso `.env.example` antigo é recusado
 * em qualquer ambiente: é público, e um JWT_SECRET com ele deixa qualquer um forjar sessão.
 *
 * `bootstrapCredentials` chama isto antes de ler, gerar ou gravar o `.env.temp`. O módulo não
 * importa nada (a lista de nomes vem de quem chama), para não criar ciclo com `credentials.ts`.
 */

/** Valor que o `.env.example` do AI Hub trazia nas quatro credenciais até a v0.8.7. */
export const LEGACY_CREDENTIAL_PLACEHOLDER = 'CHANGE_ME_GENERATE_A_SECURE_VALUE';

const generationCommands: Readonly<Record<string, string>> = {
  CREDS_KEY: 'openssl rand -hex 32',
  CREDS_IV: 'openssl rand -hex 16',
  JWT_SECRET: 'openssl rand -hex 32',
  JWT_REFRESH_SECRET: 'openssl rand -hex 32',
};

function describeGeneration(names: readonly string[]): string {
  return names
    .map((name) => `${name}: ${generationCommands[name] ?? 'openssl rand -hex 32'}`)
    .join('; ');
}

/**
 * Recusa o boot (lança) quando alguma credencial usa o placeholder antigo, em qualquer
 * ambiente, ou quando falta no ambiente com `NODE_ENV=production`. Vazio ou só espaços conta
 * como ausente, como em `bootstrapCredentials`. A mensagem cita só os nomes, nunca valores.
 */
export function assertDeploymentCredentials(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): void {
  const placeholders = names.filter((name) => env[name]?.trim() === LEGACY_CREDENTIAL_PLACEHOLDER);
  if (placeholders.length > 0) {
    throw new Error(
      `[credentials] ${placeholders.join(', ')} still ${placeholders.length > 1 ? 'use' : 'uses'} ` +
        `the ${LEGACY_CREDENTIAL_PLACEHOLDER} placeholder from .env.example. ` +
        `Generate a unique value for each (${describeGeneration(placeholders)}) before starting LibreChat.`,
    );
  }

  if (env.NODE_ENV !== 'production') {
    return;
  }

  const missing = names.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `[credentials] Refusing to start in production without ${missing.join(', ')}. ` +
        'Temporary credentials (.env.temp) belong to a single process: other replicas would reject ' +
        'the sessions and encrypted data it creates, and a restart would replace them. ' +
        `Generate stable values once (${describeGeneration(missing)}) and set them in the environment ` +
        'of every replica. Outside production (e.g. npm run backend:dev), temporary credentials are still generated.',
    );
  }
}
