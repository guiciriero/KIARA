import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { startTunnel } = require('./runtime/tunnel.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiara-tunnel-'));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function fakeCloudflared(name: string, script: string): string {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

describe.skipIf(process.platform === 'win32')('startTunnel', () => {
  it('inclui a saída do cloudflared quando ele encerra antes de criar o túnel', async () => {
    const bin = fakeCloudflared(
      'falha',
      'echo "ERR Failed to dial a quic connection" >&2; echo "ERR no such host" >&2; exit 1'
    );
    await expect(startTunnel(3000, bin)).rejects.toThrow(
      /code=1.*Saída: .*Failed to dial a quic connection.*no such host/
    );
  });

  it('resolve com a URL trycloudflare impressa pelo cloudflared', async () => {
    const bin = fakeCloudflared(
      'ok',
      'echo "https://api.trycloudflare.com ignorada" >&2; echo "https://abc-def.trycloudflare.com" >&2; sleep 5'
    );
    const tunnel = await startTunnel(3000, bin);
    expect(tunnel.url).toBe('https://abc-def.trycloudflare.com');
    tunnel.stop();
  });
});
