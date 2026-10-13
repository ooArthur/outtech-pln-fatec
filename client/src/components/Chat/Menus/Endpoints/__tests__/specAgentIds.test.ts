import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import { collectSpecAgentIds } from '../specAgents';

/**
 * Agentes referenciados por um spec eram TODOS escondidos do submenu Smart
 * Agents. A justificativa (no comentário original) era que selecionar o agente
 * direto contorna o preset do spec.
 *
 * Isso vale quando o preset carrega configuração — parâmetros, prompt, um
 * modelo diferente. Não vale quando ele só aponta para o agente: aí não há o
 * que contornar, porque o agente é autocontido (tem o próprio modelo, tools e
 * instruções) e o resultado é idêntico pelos dois caminhos. Esconder nesse caso
 * só tira o agente de onde o usuário espera encontrá-lo.
 */
const spec = (preset: Record<string, unknown>): TModelSpec =>
  ({ name: 'spec', label: 'Spec', preset }) as unknown as TModelSpec;

describe('collectSpecAgentIds', () => {
  it('não esconde agente cujo spec só aponta para ele', () => {
    const ids = collectSpecAgentIds([
      spec({ endpoint: EModelEndpoint.agents, agent_id: 'agent_abc' }),
    ]);

    expect(ids.has('agent_abc')).toBe(false);
  });

  it('esconde agente cujo spec carrega configuração de verdade', () => {
    const ids = collectSpecAgentIds([
      spec({
        endpoint: EModelEndpoint.agents,
        agent_id: 'agent_abc',
        promptPrefix: 'instrução que o spec impõe',
      }),
    ]);

    expect(ids.has('agent_abc')).toBe(true);
  });

  it('trata endpointType como campo de roteamento, não configuração', () => {
    const ids = collectSpecAgentIds([
      spec({
        endpoint: EModelEndpoint.agents,
        endpointType: EModelEndpoint.agents,
        agent_id: 'agent_abc',
      }),
    ]);

    expect(ids.has('agent_abc')).toBe(false);
  });

  it('ignora spec que não é de agente', () => {
    const ids = collectSpecAgentIds([spec({ endpoint: 'Acme', model: 'holding-claude-sonnet-5' })]);

    expect(ids.size).toBe(0);
  });

  it('ignora valores vazios no preset — não contam como configuração', () => {
    const ids = collectSpecAgentIds([
      spec({ endpoint: EModelEndpoint.agents, agent_id: 'agent_abc', promptPrefix: '' }),
    ]);

    expect(ids.has('agent_abc')).toBe(false);
  });
});
