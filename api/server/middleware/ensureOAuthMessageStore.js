/**
 * Garante onde o passport gravar a mensagem de falha do OAuth.
 *
 * Com `failureMessage: true`, o passport faz `req.session.messages.push(msg)` ANTES do
 * `failureRedirect`. Só que o express-session só é montado quando há OpenID ou SAML
 * configurado no boot (`socialLogins.js`). Sem ele, `req.session` é undefined, o passport
 * lança `TypeError: Cannot read properties of undefined (reading 'messages')` e o usuário
 * cai num 500 "An unknown error occurred." em vez do redirect de falha — foi o que
 * aconteceu no painel admin de um cliente com uma conta Google sem cadastro (2026-09-28).
 *
 * Desde a v0.8.8 o upstream tirou o `failureMessage` dos callbacks sociais sem sessão
 * (Google, Facebook, GitHub, Discord, Apple). Quem ainda usa são os callbacks SAML, e a
 * sessão do SAML só é montada no boot: um provedor SAML cadastrado depois pelo painel
 * (recarga a quente) atende sem `req.session`, e qualquer recusa da asserção daria 500.
 *
 * Com sessão de verdade, não faz nada. Sem ela, um objeto por request só evita a
 * exceção: o redirect acontece e a mensagem não sobrevive a ele — o `/oauth/error`
 * já trata a ausência e cai no erro genérico de login.
 */
function ensureOAuthMessageStore(req, _res, next) {
  if (req.session == null) {
    req.session = {};
  }
  next();
}

module.exports = ensureOAuthMessageStore;
