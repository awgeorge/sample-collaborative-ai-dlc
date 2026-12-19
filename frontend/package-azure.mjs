import { hash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const routeKeys = ['/api/agent-auth/copilot/', '/api/'];

// Consume only the named Terraform output. Neither Terraform state nor the
// process's local VITE_* settings belong in a public browser bundle.
export function dashboardConfiguration({ frontend, routes, entra_redirect, consent_redirect }) {
  const origin = frontend?.VITE_APP_ORIGIN;
  const scope = /^api:\/\/([^/]+)\/[a-zA-Z0-9._-]+$/.exec(frontend?.VITE_ENTRA_API_SCOPE);
  const app = /^wss:\/\/([a-z][a-z0-9]{5,15})-yjs\.(?:[a-z0-9-]+\.)+azurecontainerapps\.io$/.exec(
    frontend?.VITE_YJS_SERVER_URL,
  );
  if (
    !app ||
    !scope ||
    Object.values(frontend).some((value) => typeof value !== 'string') ||
    !guid.test(scope[1]) ||
    !guid.test(frontend.VITE_ENTRA_CLIENT_ID) ||
    !guid.test(frontend.VITE_ENTRA_TENANT_ID) ||
    scope[1].toLowerCase() === frontend.VITE_ENTRA_CLIENT_ID.toLowerCase() ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) ||
    frontend.VITE_AUTH_PROVIDER !== 'entra' ||
    frontend.VITE_API_BASE_URL !== origin + '/api' ||
    frontend.VITE_REALTIME_PROVIDER !== 'azure-web-pubsub' ||
    frontend.VITE_COPILOT_CONSENT_ENABLED !== 'true' ||
    Object.keys(frontend).length !== 9 ||
    entra_redirect !== origin + '/auth/callback' ||
    consent_redirect !== origin + '/auth/copilot/callback' ||
    !routes ||
    Object.keys(routes).length !== routeKeys.length
  )
    throw new Error('Expected the private collaboration_deployment output');
  const upstreams = routeKeys.map((prefix) => {
    const url = routes[prefix];
    const role = prefix === '/api/' ? 'api' : 'broker';
    if (
      typeof url !== 'string' ||
      /\.(?:scm|privatelink)\.azurewebsites\.net$/.test(url) ||
      !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)?\.azurewebsites\.net$/.test(url) ||
      !(
        url.startsWith(`https://${app[1]}-${role}.`) || url.startsWith(`https://${app[1]}-${role}-`)
      )
    )
      throw new Error('Unexpected dashboard or consent host');
    return `location ^~ ${prefix} {
    client_max_body_size 8m;
    proxy_http_version 1.1;
    proxy_request_buffering off;
    proxy_pass ${url};
    proxy_set_header Host $proxy_host;
    proxy_ssl_server_name on;
    proxy_ssl_verify on;
    proxy_ssl_verify_depth 4;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
    proxy_cache off;
    proxy_redirect off;
}`;
  });
  const ingress = `# Include in the private HTTPS server with its root set to site/.
server_name ${new URL(origin).hostname};
access_log off;
add_header Referrer-Policy no-referrer always;
${upstreams.join('\n')}
location / {
    try_files $uri /index.html;
}
`;
  return { frontend, ingress };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , input, destination = 'lambda/dist/azure-dashboard'] = process.argv;
  if (!input) throw new Error('Provide a collaboration_deployment JSON file');
  const binding = JSON.parse(await readFile(input, 'utf8'));
  const { frontend, ingress } = dashboardConfiguration(binding);
  const output = path.resolve(destination);
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output);
  try {
    for (const name of Object.keys(process.env))
      if (name.startsWith('VITE_')) delete process.env[name];
    Object.assign(process.env, frontend);
    const { build } = await import('vite');
    const bundle = await build({
      root: import.meta.dirname,
      logLevel: 'warn',
      envDir: false,
      build: { outDir: path.join(output, 'site'), emptyOutDir: false },
    });
    await writeFile(path.join(output, 'routes.conf'), ingress);
    // Keep the operator's receipt outside site/. Pin the HTML, entry
    // module and styles to the same deployment used by Vite and NGINX.
    const assets = {};
    for (const item of bundle.output) {
      if (item.fileName === 'index.html' || item.isEntry || item.fileName.endsWith('.css')) {
        const bytes = await readFile(path.join(output, 'site', item.fileName));
        assets[item.fileName] = hash('sha256', bytes);
      }
    }
    const { routes, entra_redirect, consent_redirect } = binding;
    const smoke =
      JSON.stringify(
        { version: 1, binding: { frontend, routes, entra_redirect, consent_redirect }, assets },
        null,
        2,
      ) + '\n';
    await writeFile(path.join(output, 'smoke.json'), smoke);
    console.log('Dashboard smoke SHA-256 ' + hash('sha256', smoke));
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}
