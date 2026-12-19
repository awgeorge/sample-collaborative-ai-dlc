import { copyFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { stageAzureRuntime } from './package-azure.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function packageAzureYjs(output = path.join(root, 'lambda/dist/yjs-azure')) {
  await mkdir(path.dirname(output), { recursive: true });
  // Never send an existing directory (local settings, stale code) to Docker.
  await mkdir(output);
  try {
    await stageAzureRuntime('yjs-azure', output);
    await copyFile(path.join(root, 'infra/azure/yjs.Dockerfile'), path.join(output, 'Dockerfile'));
    return output;
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(await packageAzureYjs(process.argv[2]));
