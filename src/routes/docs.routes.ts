import { readFileSync } from 'node:fs';
import { Router, static as serveStatic } from 'express';
import helmet from 'helmet';
import { getAbsoluteFSPath } from 'swagger-ui-dist';
import { parse } from 'yaml';

const source = readFileSync(
  new URL('../../openapi.yaml', import.meta.url),
  'utf8',
);
const specification: unknown = parse(source);
export const docsRouter = Router();
docsRouter.get('/openapi.yaml', (_req, res) =>
  res.type('application/yaml').send(source),
);
docsRouter.use(
  '/docs',
  helmet.contentSecurityPolicy({
    directives: { upgradeInsecureRequests: null },
  }),
);
docsRouter.get('/docs/openapi.json', (_req, res) => res.json(specification));
docsRouter.get('/docs/init.js', (_req, res) =>
  res.type('application/javascript').send(`
window.addEventListener('load', function () {
  window.ui = SwaggerUIBundle({
    url: '/docs/openapi.json', dom_id: '#swagger-ui', deepLinking: true,
    validatorUrl: null, persistAuthorization: false,
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
    layout: 'StandaloneLayout'
  });
});
`),
);
docsRouter.get(['/docs', '/docs/'], (_req, res) =>
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ledgerly API documentation</title><link rel="stylesheet" href="/docs/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="/docs/swagger-ui-bundle.js"></script>
<script src="/docs/swagger-ui-standalone-preset.js"></script><script src="/docs/init.js"></script></body></html>`),
);
docsRouter.use('/docs', serveStatic(getAbsoluteFSPath(), { index: false }));
