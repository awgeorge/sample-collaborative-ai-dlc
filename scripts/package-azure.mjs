import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
export async function packageAzure(target, destination) {
  if (
    !['azure-api', 'azure-intent-broker', 'azure-broker', 'azure-quorum', 'yjs-azure'].includes(
      target,
    )
  )
    throw new Error('Unknown Azure package target');
  const yjs = target === 'yjs-azure';
  const quorum = target === 'azure-quorum';
  const intent = target === 'azure-intent-broker';
  const owner = yjs ? 'yjs-server' : quorum || intent ? 'azure-broker' : target;
  const entry = intent
    ? 'intent-host.js'
    : yjs
      ? 'server-azure.js'
      : quorum
        ? 'quorum-host.js'
        : 'index.js';
  const directory =
    destination ??
    path.join(
      root,
      `lambda/${owner}/${quorum ? '.build-quorum' : intent ? '.build-intent' : '.build'}`,
      ...(yjs ? ['azure'] : []),
    );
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
  if (target === 'azure-api') hostDependencies.push('durable-functions');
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
