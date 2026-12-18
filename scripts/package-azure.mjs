import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const targets = {
  'azure-api': { owner: 'azure-api', entry: 'index.js', durable: true },
  'azure-broker': { owner: 'azure-broker', entry: 'index.js' },
  'azure-quorum': { owner: 'azure-broker', entry: 'quorum-host.js', output: '.build-quorum' },
  'azure-intent-broker': {
    owner: 'azure-broker',
    entry: 'intent-host.js',
    output: '.build-intent',
  },
  'azure-intent-controller': {
    owner: 'azure-api',
    entry: 'intent-controller-host.js',
    output: '.build/intent-controller',
    durable: true,
  },
  'azure-intent-gateway': {
    owner: 'azure-api',
    entry: 'intent-gateway-host.js',
    output: '.build/intent-gateway',
  },
  'yjs-azure': { owner: 'yjs-server', entry: 'server-azure.js', output: '.build/azure' },
};
export async function packageAzure(target, destination) {
  if (!Object.hasOwn(targets, target)) throw new Error('Unknown Azure package target');
  const { owner, entry, output = '.build', durable } = targets[target];
  const yjs = target === 'yjs-azure';
  const quorum = target === 'azure-quorum';
  const directory = destination ?? path.join(root, 'lambda', owner, output);
  await mkdir(directory, { recursive: true });
  const result = await build({
    entryPoints: [path.join(root, `lambda/${owner}/${entry}`)],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: path.join(directory, 'index.js'),
    metafile: true,
    banner: {
      js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);",
    },
    external: [
      '@azure/*',
      '@opentelemetry/*',
      'durable-functions',
      '@cedar-policy/cedar-wasm/nodejs',
      'pg',
      'jose',
      'ws',
      'yjs',
      'lib0/*',
      'y-protocols/*',
    ],
  });
  const awsImports = Object.keys(result.metafile.inputs).filter((name) =>
    /(?:@aws-sdk|gremlin|neptune)/.test(name),
  );
  if (awsImports.length)
    throw new Error(`Azure API unexpectedly bundled AWS/Gremlin modules: ${awsImports.join(', ')}`);
  const provider = JSON.parse(
    await readFile(path.join(root, 'lambda/shared/platform/package.json'), 'utf8'),
  );
  const host = JSON.parse(await readFile(path.join(root, `lambda/${owner}/package.json`), 'utf8'));
  const hostDependencies = yjs ? ['ws', 'yjs', 'lib0', 'y-protocols'] : ['@azure/functions'];
  if (durable) hostDependencies.push('durable-functions');
  await writeFile(
    path.join(directory, 'package.json'),
    `${JSON.stringify(
      {
        name: `aidlc-${target}`,
        private: true,
        type: 'module',
        main: quorum ? 'host.js' : 'index.js',
        dependencies: {
          ...provider.dependencies,
          ...Object.fromEntries(hostDependencies.map((name) => [name, host.dependencies[name]])),
        },
      },
      null,
      2,
    )}\n`,
  );
  // Functions indexes the hosted entry. Keep the registration library inert
  // for trusted callers that compose an injected runner during a route drain.
  if (quorum)
    await writeFile(
      path.join(directory, 'host.js'),
      "import { startQuorumModelHost } from './index.js';\nawait startQuorumModelHost();\n",
    );
  if (!yjs)
    await cp(path.join(root, 'lambda/azure-api/host.json'), path.join(directory, 'host.json'));
  await cp(path.join(root, 'lambda/shared/policies'), path.join(directory, 'policies'), {
    recursive: true,
    filter: (file) =>
      ['policies', 'space.cedar', 'space.cedarschema'].includes(path.basename(file)),
  });
  await cp(
    path.join(root, 'lambda/shared/platform/postgres/schema.sql'),
    path.join(directory, 'schema.sql'),
  );
  await cp(
    path.join(root, 'lambda/shared/platform/postgres/migrations'),
    path.join(directory, 'migrations'),
    {
      recursive: true,
      filter: (file) =>
        path.basename(file) === 'migrations' || /^\d+[-\w]+\.sql$/.test(path.basename(file)),
    },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ?? 'azure-api';
  await packageAzure(target);
  console.log(`${target} package built (not deployed or cloud-qualified).`);
}
