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

export function policies({ policyExclusionReasons }, { policyPasses }, compare) {
  const seller = i => ({
    peerId: '0x' + i.toString(16).padStart(40, '0'), trustScore: 80, reputation: 74,
    unverifiedReason: null, teeCapable: true, inputUsdPerMillion: 2, outputUsdPerMillion: 6,
    cachedInputUsdPerMillion: null, imageUsdPerImage: null,
  });
  const baseline = { minTrustScore: 65, minReputation: 74, requireVerified: true, requireTee: true,
    maxInputUsdPerMillion: 2, maxOutputUsdPerMillion: 6, maxImageUsdPerImage: 0.5 };
  const candidates = [seller(1)];
  for (const field of ['trustScore', 'reputation', 'inputUsdPerMillion', 'outputUsdPerMillion', 'cachedInputUsdPerMillion', 'imageUsdPerImage']) {
    for (const value of [null, 0, 0.25, 2, 4, 6, 99]) candidates.push({ ...seller(candidates.length + 1), [field]: value });
  }
  candidates.push({ ...seller(1), teeCapable: false }, { ...seller(2), unverifiedReason: 'not verified' });
  const known = [seller(1).peerId, seller(3).peerId.slice(2), seller(10).peerId.toUpperCase()];
  const variants = [{}, { allowedPeerIds: [] }, { allowedPeerIds: known }, { blockedPeerIds: known },
    { allowedPeerGroups: [{ peerIds: known }, { peerIds: [known[0]] }] }, { allowedPeerGroups: [{}] }];
  for (const restrictions of variants) for (const buyer of [{}, { minTrustScore: 60, blockedPeerIds: [known[2]] }]) {
    const request = { ...baseline, ...restrictions };
    const routes = candidates.map((_, i) => ({ effectiveReputationScore: i % 3 ? 51 : 61 }));
    const passed = policyPasses(routes, candidates, request, buyer, false);
    assert.ok(passed);
    candidates.forEach((f, i) => {
      const a = policyExclusionReasons(request, f);
      const b = policyExclusionReasons(buyer, { ...f, trustScore: routes[i].effectiveReputationScore });
      assert.equal(!!passed[9 + i * 10], a.length + b.length === 0);
    });
    assert.equal(policyPasses(routes, candidates, request, buyer, true), null);
  }

  for (const n of [2, 128, 512]) {
    const facts = Array.from({ length: n }, (_, i) => seller(i));
    const routes = facts.map(f => ({ effectiveReputationScore: f.trustScore }));
    const buyer = { minTrustScore: 60, blockedPeerIds: known };
    const filter = fast => {
      const mask = fast && routes.length > 2 && policyPasses(routes, facts, baseline, buyer, false);
      return routes.filter((r, i) => {
        if (mask && mask[9 + i * 10]) return true;
        const f = facts[i];
        const a = policyExclusionReasons(baseline, f);
        const b = policyExclusionReasons(buyer, { ...f, trustScore: r.effectiveReputationScore });
        return !a.length && !b.length;
      });
    };
    compare('policy ' + n, () => filter(false), () => filter(true), Math.ceil(100 / n));
  }
  console.log('ok   automatic policy, seller capabilities, peer groups, prices and trust');
}
