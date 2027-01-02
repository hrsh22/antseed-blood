import assert from 'node:assert/strict';

export function ranking(api, blood, compare) {
  const now = 1700000000000;
  const defaults = api.DEFAULT_MODEL_ROUTING_PREFERENCES;
  const preview = { advance: false, rotationKey: 'preview' };
  let seed = 7;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
  const pick = values => values[random(values.length)];
  const id = i => i.toString(16).padStart(40, '0');
  function check(routes, prefs = defaults) {
    const rows = blood.scoreRoutes(routes, prefs, now);
    assert.ok(rows);
    for (let i = 0; i < routes.length; i++) {
      const r = routes[i], at = 4 + 8 * i;
      assert.equal(rows[at] < 4, api.isModelRouteEligible(r, prefs));
      assert.equal(Boolean(rows[at] & 2), api.isModelRouteCoolingDown(r, now));
      assert.equal(rows[at + 1], api.scoreModelRoute(r, prefs, now).score);
      assert.equal(rows[at + 2], api.modelRouteTotalPrice(r) ?? -1);
    }
    const original = api.rankModelRoutes(routes, prefs, now, preview);
    const migrated = blood.rankBuyerRoutes(routes, prefs, now, preview);
    assert.equal(migrated.length, original.length);
    migrated.forEach((route, i) => assert.equal(route, original[i]));
  }
  check([]);
  const metrics = [null, undefined, NaN, Infinity, -Infinity, '25', -1, 0, 0.1, 20, 25.5, 59, 60, 100, 125];
  for (let i = 0; i < 200; i++) {
    const routes = Array.from({ length: random(65) }, (_, j) => Object.freeze({
      peerId: pick([id(j), ' 0X' + id(j).toUpperCase() + ' ', 'same', 'é' + j, 'other-' + j]),
      effectiveReputationScore: pick(metrics), onChainReputationScore: pick(metrics), reputationScore: pick(metrics),
      inputUsdPerMillion: pick(metrics), outputUsdPerMillion: pick(metrics), peerFailureStreak: pick(metrics),
      speechUsdPerCharacter: pick(metrics), minImageUsdPerImage: pick(metrics),
      peerCooldownUntil: pick([undefined, NaN, Infinity, now, now + 1, now + 480000, now + 480001]),
    }));
    check(Object.freeze(routes), {
      minTrustScore: pick([-1, 0, 60, 95]), preferFreePeers: Boolean(i % 2), maxInputUsdPerMillion: pick([0, 3, 25]),
      allowedPeerIds: pick([[], [' '], ['0x' + id(0), 'SAME', id(3)], ['same']]),
      blockedPeerIds: pick([[], ['other-2'], ['same', id(3)], ['É1']]),
    });
  }

  const tied = ['C', 'a', '0xB'].map(peerId => ({ peerId, reputationScore: 80, inputUsdPerMillion: 1, outputUsdPerMillion: 2 }));
  const mixed = [...tied, { ...tied[0], peerId: 'd', inputUsdPerMillion: 2 }];
  for (const advance of [false, true, true, false, true, true]) {
    const baseline = api.rankModelRoutes(mixed, defaults, now, { rotationKey: 'baseline', advance });
    const actual = blood.rankBuyerRoutes(mixed, defaults, now, { rotationKey: 'blood', advance });
    assert.deepEqual(actual, baseline);
  }
  // Interleave official and native calls in the same pool. They must
  // consume exactly one turn between them when the first was a preview.
  const same = { rotationKey: 'shared' };
  const before = api.rankModelRoutes(mixed, defaults, now, { ...same, advance: false });
  assert.deepEqual(blood.rankBuyerRoutes(mixed, defaults, now, same), before);
  assert.notEqual(api.rankModelRoutes(mixed, defaults, now, same)[0], before[0]);
  const overflow = [{ ...mixed[0], peerFailureStreak: Number.MAX_VALUE }, ...mixed];
  assert.deepEqual(blood.rankBuyerRoutes(overflow, defaults, now, preview), api.rankModelRoutes(overflow, defaults, now, preview));
  for (const n of [2, 16, 128, 512]) {
    const routes = Array.from({ length: n }, (_, i) => ({
      peerId: id(i), effectiveReputationScore: random(100),
      inputUsdPerMillion: random(900) / 100, outputUsdPerMillion: random(500) / 100,
      peerFailureStreak: random(4), peerCooldownUntil: i % 5 ? null : now + 1000,
    }));
    for (const prefs of [defaults, { ...defaults, blockedPeerIds: [id(2), id(8), id(21)] }]) {
      check(routes, prefs);
      compare('rank ' + n + (prefs === defaults ? '' : ' blocked'),
        () => api.rankModelRoutes(routes, prefs, now, preview),
        () => blood.rankBuyerRoutes(routes, prefs, now, preview), Math.max(1, Math.floor(100 / n)));
    }
  }
  console.log('ok   scores, eligibility, ordering and shared seller rotation');
}
