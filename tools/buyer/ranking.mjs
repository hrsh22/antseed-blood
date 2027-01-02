// Installed alongside blood.mjs. Keep the shared @antseed/node rotation
// counter and the buyer's independent policy and eligibility checks.
import { modelRouteReputationScore, rankModelRoutes } from '@antseed/node';
import { score } from './blood.mjs';

const number = x => typeof x === 'number' ? x : NaN;
const normalize = id => id.trim().toLowerCase().replace(/^0x/, '');
function peerSet(ids) {
  if (!ids.length) return null;
  const set = new Set(ids.map(normalize).filter(Boolean));
  return set.size ? set : null;
}

export function scoreRoutes(routes, prefs, now) {
  const blocked = peerSet(prefs.blockedPeerIds);
  const allowed = peerSet(prefs.allowedPeerIds);
  const rows = new Float64Array(4 + 8 * routes.length);
  rows[0] = now;
  rows[1] = prefs.minTrustScore;
  rows[2] = prefs.maxInputUsdPerMillion;
  rows[3] = prefs.preferFreePeers ? 1 : 0;
  for (let i = 0, at = 4; i < routes.length; i++, at += 8) {
    const r = routes[i];
    const id = blocked || allowed ? normalize(r.peerId) : '';
    rows[at] = !blocked?.has(id) && (!allowed || allowed.has(id)) ? 1 : 0;
    rows[at + 1] = modelRouteReputationScore(r) ?? NaN;
    rows[at + 2] = number(r.inputUsdPerMillion);
    rows[at + 3] = number(r.outputUsdPerMillion);
    rows[at + 4] = number(r.speechUsdPerCharacter);
    rows[at + 5] = number(r.minImageUsdPerImage);
    rows[at + 6] = number(r.peerCooldownUntil);
    rows[at + 7] = number(r.peerFailureStreak);
  }
  return score(rows) ? rows : null;
}

export function rankBuyerRoutes(routes, prefs, now = Date.now(), options) {
  if (routes.length < 2) return routes.slice();
  const rows = scoreRoutes(routes, prefs, now);
  if (!rows) return rankModelRoutes(routes, prefs, now, options);
  const ranked = new Array(routes.length);
  let start = 0;
  while (start < routes.length) {
    let end = start + 1;
    while (end < routes.length && rows[8 + 8 * end]) end++;
    if (end === start + 1) {
      ranked[start] = routes[rows[7 + 8 * start]];
    } else {
      const group = [];
      for (let i = start; i < end; i++) group.push(routes[rows[7 + 8 * i]]);
      // Only the head group participates in the official rotation. Ties
      // elsewhere use the original locale-aware, stable peer comparison.
      const sorted = start === 0
        ? rankModelRoutes(group, prefs, now, options)
        : group.sort((a, b) => normalize(a.peerId).localeCompare(normalize(b.peerId)));
      for (let i = start; i < end; i++) ranked[i] = sorted[i - start];
    }
    start = end;
  }
  return ranked;
}
