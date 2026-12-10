import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';

it.each(['uncaughtException', 'unhandledRejection'] as const)(
  'logs %s without its secret reason and exits cleanly with failure',
  async (event) => {
    const fault =
      event === 'uncaughtException'
        ? 'throw new Error("private-api-key")'
        : 'void Promise.reject(new Error("private-api-key"))';
    const code = `const { config } = await import('./src/config.ts'); config.PORT = 0;
    await import('./src/server.ts'); setImmediate(() => { ${fault}; });`;
    const result = await new Promise<{ code: number | null; output: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', code],
          {
            cwd: process.cwd(),
            env: { ...process.env, LOG_LEVEL: 'info', NODE_ENV: 'test' },
            windowsHide: true,
          },
        );
        let output = '';
        const timeout = setTimeout(() => {
          child.kill();
          reject(new Error('Fatal shutdown did not exit'));
        }, 10000);
        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once('close', (exitCode) => {
          clearTimeout(timeout);
          resolve({ code: exitCode, output });
        });
      },
    );
    expect(result.code).toBe(1);
    expect(result.output).toContain(`"event":"${event}"`);
    expect(result.output).toContain('Shutting down');
    expect(result.output).not.toContain('private-api-key');
    expect(result.output).not.toContain('Shutdown timed out');
  },
  15000,
);
