// Installed only in the isolated CLI. Antseed chooses the policy, target
// strings and first genuine turn before asking Blood to encode them.
import { createRequire } from 'node:module';
const native = createRequire(import.meta.url)('./buyer.node');
const empty = '';
function quoted(obj, key) {
  return Object.hasOwn(obj, key) && typeof obj[key] === 'string' ? JSON.stringify(obj[key]) : empty;
}

export function rewrite(src, obj, strip) {
  return native.rewrite(src, strip ? empty : quoted(obj, 'model'), strip ? empty : quoted(obj, 'service'), strip);
}

export function session(src, input, last) {
  return native.session(src, input, last);
}

export const serviceName = native.service;
