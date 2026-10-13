/**
 * `POST /api/admin/login/local` (senha de ADMIN para o painel) fecha com
 * `ADMIN_SSO_ONLY=true` — a MESMA variável, com a mesma leitura, que o painel usa para só
 * entrar por SSO (`process.env.ADMIN_SSO_ONLY === 'true'` em admin/src/server/auth.ts).
 *
 * O painel já recusa o login local no servidor dele com a variável ligada; sem esta
 * trava, a rota do chat continuava aceitando senha de ADMIN de quem a chamasse direto,
 * num deploy que declarou entrar só pelo SSO. Ausente/desligada, a rota segue aberta: é
 * o acesso de emergência do painel quando o IdP está fora do ar. A recusa vem antes do
 * limitador e da verificação da senha: nada da credencial é avaliado.
 */
function adminSsoOnly() {
  return (process.env.ADMIN_SSO_ONLY ?? '').trim().toLowerCase() === 'true';
}

function checkAdminLocalLoginEnabled(req, res, next) {
  if (!adminSsoOnly()) {
    return next();
  }
  return res.status(403).json({
    message: 'Local admin login is disabled (SSO only).',
    error_code: 'ADMIN_SSO_ONLY',
  });
}

module.exports = checkAdminLocalLoginEnabled;
