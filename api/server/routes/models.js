const express = require('express');
const { modelController, modelPricingController } = require('~/server/controllers/ModelController');
const { requireJwtAuth, configMiddleware } = require('~/server/middleware/');

const router = express.Router();

/**
 * ⚠️ `configMiddleware` é OBRIGATÓRIO aqui.
 *
 * O modelController recorta o catálogo pelas `modelSpecs` do usuário — é o que
 * impede o construtor de agente de listar os modelos das outras empresas. Esse
 * recorte lê `req.config`, que só existe se este middleware rodar.
 *
 * Sem ele o `req.config` vem `undefined`, a função entende "deploy sem specs" e
 * devolve o catálogo INTEIRO, sem erro nenhum — foi exatamente o que aconteceu
 * em produção: a correção estava no lugar e não surtia efeito.
 */
router.get('/', requireJwtAuth, configMiddleware, modelController);

/**
 * Preço de catálogo/orientação de uso por modelo (legenda do chat).
 *
 * ⚠️ Mesma exigência de `configMiddleware` da rota acima, e pelo mesmo motivo:
 * a autorização desta rota é o recorte de `loadModels`, que depende de
 * `req.config`. Sem o middleware, a legenda passaria a expor preço de modelo de
 * outra empresa.
 */
router.get('/pricing', requireJwtAuth, configMiddleware, modelPricingController);

module.exports = router;
