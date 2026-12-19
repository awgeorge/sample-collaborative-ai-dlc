import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'lambda/shared/platform/test/**/*.test.js',
      'scripts/test/azure-bootstrap.platform.js',
      'scripts/test/azure-qualification.platform.js',
    ],
    globalSetup: ['./test/platform-setup.js'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    maxWorkers: 2,
  },
});
