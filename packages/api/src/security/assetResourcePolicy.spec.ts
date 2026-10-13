import express from 'express';
import request from 'supertest';

import type { Express } from 'express';

import type { AssetResourcePolicy } from './assetResourcePolicy';

import { createAssetResourcePolicy } from './assetResourcePolicy';
import { createSecurityHeaders } from './headers';

/** Monta o app como o `api/server/index.js`: cabeçalhos de base antes de toda rota. */
function appWith(env: NodeJS.ProcessEnv, policy: AssetResourcePolicy = 'cross-origin'): Express {
  const app = express();
  const securityHeaders = createSecurityHeaders(env);
  if (securityHeaders) {
    app.use(securityHeaders);
  }
  app.get('/asset', createAssetResourcePolicy(policy, env), (_req, res) => {
    res.status(200).send('png');
  });
  app.get('/api/other', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('createAssetResourcePolicy', () => {
  it('libera o asset para o painel em outra origem, sem mexer no resto', async () => {
    const app = appWith({});

    const asset = await request(app).get('/asset');
    const other = await request(app).get('/api/other');

    expect(asset.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(other.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it('aplica same-site quando pedido (foto de perfil)', async () => {
    const res = await request(appWith({}, 'same-site')).get('/asset');

    expect(res.headers['cross-origin-resource-policy']).toBe('same-site');
  });

  it('mantém os outros cabeçalhos de base no asset', async () => {
    const res = await request(appWith({})).get('/asset');

    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
  });

  it.each(['same-origin', 'SAME-SITE', ' cross-origin '])(
    'respeita a política escolhida pelo operador (%s)',
    async (value) => {
      const res = await request(appWith({ CROSS_ORIGIN_RESOURCE_POLICY: value }, 'same-site')).get(
        '/asset',
      );

      expect(res.headers['cross-origin-resource-policy']).toBe(value.trim().toLowerCase());
    },
  );

  it('não põe cabeçalho quando o operador desligou a política', async () => {
    const res = await request(appWith({ CROSS_ORIGIN_RESOURCE_POLICY: 'off' })).get('/asset');

    expect(res.headers['cross-origin-resource-policy']).toBeUndefined();
  });

  it('não põe cabeçalho com SECURITY_HEADERS desligado', async () => {
    const res = await request(appWith({ SECURITY_HEADERS: 'false' })).get('/asset');

    expect(res.headers['cross-origin-resource-policy']).toBeUndefined();
  });

  it('valor inválido conta como padrão (o helmet avisa e usa same-origin)', async () => {
    const app = appWith({ CROSS_ORIGIN_RESOURCE_POLICY: 'sameorigin' });

    const asset = await request(app).get('/asset');
    const other = await request(app).get('/api/other');

    expect(asset.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(other.headers['cross-origin-resource-policy']).toBe('same-origin');
  });
});
