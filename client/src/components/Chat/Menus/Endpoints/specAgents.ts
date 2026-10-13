import { isAgentsEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';

/**
 * Campos do preset que apenas ROTEIAM para o agente — não configuram nada.
 * Um preset feito só deles não tem o que ser "contornado".
 */
const ROUTING_ONLY_PRESET_FIELDS = new Set(['endpoint', 'endpointType', 'agent_id', 'spec']);

/**
 * IDs de agentes que devem ser escondidos do submenu Agentes Personalizados.
 *
 * A regra original escondia TODO agente referenciado por um spec, porque
 * selecioná-lo direto contorna o preset do spec. Isso vale quando o preset
 * carrega configuração — um prompt imposto, parâmetros, um modelo diferente.
 *
 * Não vale quando o preset só aponta para o agente. Aí os dois caminhos são
 * equivalentes: o agente é autocontido (tem o próprio modelo, tools e
 * instructions), e esconder apenas o tira de onde o usuário espera achá-lo.
 * É o caso dos agentes de geração de imagem, cujo spec existe para dar o
 * atalho "Criar imagem" — não para configurá-los.
 *
 * Valor vazio não conta como configuração: um `promptPrefix: ''` herdado de
 * um patch global não deveria esconder o agente.
 */
export function collectSpecAgentIds(specs: TModelSpec[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const spec of specs ?? []) {
    const preset = spec.preset as Record<string, unknown> | undefined;
    const agentId = preset?.agent_id as string | undefined;
    if (!preset || !agentId || !isAgentsEndpoint(preset.endpoint as string)) {
      continue;
    }
    const carregaConfig = Object.entries(preset).some(
      ([campo, valor]) =>
        !ROUTING_ONLY_PRESET_FIELDS.has(campo) &&
        valor != null &&
        valor !== '' &&
        !(Array.isArray(valor) && valor.length === 0),
    );
    if (carregaConfig) {
      ids.add(agentId);
    }
  }
  return ids;
}
