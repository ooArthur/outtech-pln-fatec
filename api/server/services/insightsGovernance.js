const { SystemCapabilities } = require('@librechat/data-schemas');

/**
 * AI Hub — governança de conteúdo do Insights do upstream (v0.8.8, `ENABLE_INSIGHTS`).
 *
 * O painel do Insights mostra, para os agentes que o principal alcança (papel ADMIN: todos
 * os da empresa; `read:insights`: todos; `VIEW` + `VIEW_INSIGHTS` no agente: aquele), a
 * PRIMEIRA MENSAGEM das conversas de outras pessoas com o agente. Ver conteúdo de conversa
 * de outra pessoa, no AI Hub, exige `read:conversations` e deixa `conversation_viewed` na
 * trilha do painel (`routes/admin/conversations.js`). Sem isto, o dono de um agente com
 * `VIEW_INSIGHTS` lia o que os colegas perguntaram, e o admin lia sem deixar registro.
 *
 * - sem `read:conversations` na empresa: a primeira mensagem sai vazia e a resposta marca
 *   `latest.firstMessageRestricted` (a tela esconde a coluna); uso e totais continuam;
 * - com a capability: cada conversa cuja primeira mensagem sai na resposta grava um
 *   `conversation_viewed` (dono da conversa como alvo, `metadata.source: 'insights'`).
 *
 * O escopo por empresa não muda: `getInsights` filtra pela empresa de quem pede e o
 * plugin de isolamento escopa as agregações.
 *
 * @param {object} deps
 * @param {(options: object) => Promise<import('librechat-data-provider').TInsightsResponse>} deps.getInsights
 * @param {(user: object, capability: string) => Promise<boolean>} deps.hasCapability
 * @param {(entry: object) => Promise<boolean|void>} deps.recordAdminAudit nunca lança; `false` = não gravou
 * @returns {(req: ServerRequest, options: object) => Promise<import('librechat-data-provider').TInsightsResponse>}
 */
/** Resposta sem o conteúdo das primeiras mensagens; uso e totais seguem, e a tela esconde a coluna. */
function restrictFirstMessages(insights, conversations) {
  return {
    ...insights,
    latest: {
      ...insights.latest,
      conversations: conversations.map((conversation) => ({ ...conversation, firstMessage: '' })),
      firstMessageRestricted: true,
    },
  };
}

function createGovernedInsightsReader({ getInsights, hasCapability, recordAdminAudit }) {
  return async function readGovernedInsights(req, options) {
    const insights = await getInsights(options);
    const conversations = insights?.latest?.conversations ?? [];
    const withContent = conversations.filter(
      (conversation) =>
        typeof conversation.firstMessage === 'string' && conversation.firstMessage !== '',
    );
    if (withContent.length === 0) {
      return insights;
    }

    const user = req.user;
    const capabilityUser = {
      id: user.id,
      role: user.role ?? '',
      tenantId: user.tenantId,
      idOnTheSource: user.idOnTheSource ?? null,
    };
    if (!(await hasCapability(capabilityUser, SystemCapabilities.READ_CONVERSATIONS))) {
      return restrictFirstMessages(insights, conversations);
    }

    const actorName = user.name || user.username || user.email || '';
    const recorded = await Promise.all(
      withContent.map((conversation) =>
        recordAdminAudit({
          action: 'conversation_viewed',
          actorId: user.id,
          actorName,
          targetPrincipalType: 'user',
          targetPrincipalId: conversation.userId,
          conversationId: conversation.conversationId,
          tenantId: user.tenantId,
          metadata: { messages: 1, source: 'insights', agentId: conversation.agentId },
        }),
      ),
    );
    /* Falha fechado: conteúdo de conversa de outra pessoa só sai com a auditoria gravada.
     * `recordAdminAudit` não lança, então a falha chega como `false`; sem este teste o
     * conteúdo seguia na resposta sem rastro. As entradas que chegaram a gravar ficam (é
     * melhor auditar a mais). Mesma resposta do caso sem `read:conversations`. */
    if (recorded.some((ok) => ok === false)) {
      return restrictFirstMessages(insights, conversations);
    }
    return insights;
  };
}

module.exports = { createGovernedInsightsReader };
