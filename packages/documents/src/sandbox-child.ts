/**
 * Runs inside the document sandbox process (see sandbox.ts). It reads exactly one file and exits.
 * Network access is switched off before any document code loads: a malicious PDF or archive cannot
 * reach the internet or the private network from here. In production this process should also run
 * in a container started with --network none; this guard is the in-process layer.
 */
// `import x = require()` binds the real module objects, which can be patched; namespace imports cannot.
import dns = require('node:dns');
import http = require('node:http');
import https = require('node:https');
import net = require('node:net');
// extract.ts loads pdf.js and Tesseract lazily, inside its functions, so they load after the guard below.
import { extractDocument } from './extract';

function blocked(): never {
  throw new Error('Network access is disabled inside the document sandbox');
}
for (const mod of [http, https]) {
  Object.assign(mod, { request: blocked, get: blocked });
}
net.Socket.prototype.connect = blocked as never;
Object.assign(dns, { lookup: blocked, resolve: blocked });
const realFetch = globalThis.fetch;
// pdf.js turns rendered pages into bytes through a data: URL, which never leaves the process.
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith('data:')) blocked();
  return realFetch(input, init);
}) as typeof fetch;

process.once('message', async (msg: { bytes: Uint8Array; ocr: boolean; name: string }) => {
  try {
    const result = await extractDocument(new Uint8Array(msg.bytes), { ocr: msg.ocr }, 1, msg.name);
    process.send!({ result }, () => process.exit(0));
  } catch (e) {
    process.send!({ error: e instanceof Error ? e.message : String(e) }, () => process.exit(1));
  }
});
