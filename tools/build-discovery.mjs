#!/usr/bin/env node
// Make an on-demand executable with absolute paths. The gateway strips
// PATH, HOME, NODE_OPTIONS and wallet credentials from the buyer process.
import { chmodSync, accessSync, constants, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { expectCheckout } from './upstream.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const upstream = resolve(process.argv[2] ?? '../antseed-upstream');
const sdk = join(upstream, 'packages/node');
expectCheckout(upstream, 'packages/node');
const discovery = pathToFileURL(join(sdk, 'dist/discovery/index.js')).href;
const { DHTNode, PeerLookup, HttpMetadataResolver, DEFAULT_DHT_CONFIG, DEFAULT_LOOKUP_CONFIG } = await import(discovery);
if (!PeerLookup?.prototype.verifyMetadataSignature || !DHTNode || !PeerLookup?.prototype.resolveLookupResults || !DHTNode.prototype.lookupMany || !HttpMetadataResolver || !DEFAULT_DHT_CONFIG?.operationTimeoutMs || !DEFAULT_LOOKUP_CONFIG?.maxAnnouncementAgeMs) throw Error('Missing Antseed discovery SDK');
const binary = join(root, 'build/antseed');
accessSync(binary, constants.X_OK);
const verify = new URL('metadata.mjs', import.meta.url);
const helper = join(root, 'build/resolve-peers.mjs');
const implementation = new URL('resolve-peers.mjs', import.meta.url);
mkdirSync(join(root, 'build'), { recursive: true });
writeFileSync(helper, '#!' + process.execPath + '\nimport { resolvePeers } from ' + JSON.stringify(implementation.href) +
  ';\nimport { withVerifier } from ' + JSON.stringify(verify.href) +
  ';\nconst rows = await withVerifier(await import(' + JSON.stringify(discovery) + '), ' + JSON.stringify(binary) +
  ', sdk => resolvePeers(sdk, process.argv.slice(2)));\n' +
  'process.stdout.write(JSON.stringify(rows));\n');
chmodSync(helper, 0o755);
console.log(helper);
