import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SessionKeyManager,
} from "../src/session-key-manager.js";
import type {
  SessionKeyEntry,
  SessionPolicyRule,
} from "../src/session-key-manager.js";

// ─── Shared fixtures ─────────────────────────────────────────────────────────

const SAMPLE_RULES: SessionPolicyRule[] = [
  {
    smartAccount: "CACCOUNT111",
    contextRuleId: 42,
    targetContract: "CTOKEN111",
    allowedFns: ["transfer", "approve"],
    validUntilLedger: 5000,
  },
];

function makeManager(): SessionKeyManager {
  return new SessionKeyManager();
}

function makeEntry(overrides: Partial<SessionKeyEntry> = {}): SessionKeyEntry {
  return {
    sessionId: 1,
    targetContract: "CTOKEN111",
    allowedFns: ["transfer"],
    validUntilLedger: 5000,
    createdAt: Date.now(),
    isRevoked: false,
    ...overrides,
  };
}

// ─── convertTtlToLedger ───────────────────────────────────────────────────────

describe("convertTtlToLedger", () => {
  it("converts 60 minutes at ledger 1000 to 1720 (default 12 ledgers/min)", () => {
    const mgr = makeManager();
    // 1000 + 60 * 12 = 1000 + 720 = 1720
    assert.equal(mgr.convertTtlToLedger(60, 1000), 1720);
  });

  it("converts 1440 minutes (24 h) at ledger 500 to 17780 (default 12 ledgers/min)", () => {
    const mgr = makeManager();
    // 500 + 1440 * 12 = 500 + 17280 = 17780
    assert.equal(mgr.convertTtlToLedger(1440, 500), 17780);
  });

  it("honours a custom ledgersPerMinute override", () => {
    const mgr = makeManager();
    // 1000 + 10 * 60 = 1600  (using 60 ledgers/min)
    assert.equal(mgr.convertTtlToLedger(10, 1000, 60), 1600);
  });

  it("returns currentLedger unchanged for a 0-minute TTL", () => {
    const mgr = makeManager();
    assert.equal(mgr.convertTtlToLedger(0, 999), 999);
  });
});

// ─── buildCreateSessionParams ─────────────────────────────────────────────────

describe("buildCreateSessionParams", () => {
  it("returns an object with the correct allowedFns and no validUntilLedger when omitted", () => {
    const mgr = makeManager();
    const params = mgr.buildCreateSessionParams(["transfer", "approve"]);
    assert.deepEqual(params, { allowedFns: ["transfer", "approve"] });
    assert.equal("validUntilLedger" in params, false);
  });

  it("includes validUntilLedger when provided", () => {
    const mgr = makeManager();
    const params = mgr.buildCreateSessionParams(["burn"], 9999);
    assert.deepEqual(params, { allowedFns: ["burn"], validUntilLedger: 9999 });
  });

  it("preserves an empty allowedFns array", () => {
    const mgr = makeManager();
    const params = mgr.buildCreateSessionParams([]);
    assert.deepEqual(params.allowedFns, []);
  });
});

// ─── testPermission ───────────────────────────────────────────────────────────

describe("testPermission", () => {
  it("allows an allowlisted function on the matching contract before expiry", () => {
    const mgr = makeManager();
    const result = mgr.testPermission(SAMPLE_RULES, {
      targetContract: "CTOKEN111",
      fnName: "transfer",
      currentLedger: 4500,
      contextRuleType: "CallContract",
    });
    assert.equal(result.allowed, true);
    assert.equal(result.matchedRuleId, 42);
  });

  it("blocks a function not in the allowlist", () => {
    const mgr = makeManager();
    const result = mgr.testPermission(SAMPLE_RULES, {
      targetContract: "CTOKEN111",
      fnName: "burn",
      currentLedger: 4500,
      contextRuleType: "CallContract",
    });
    assert.equal(result.allowed, false);
    assert.match(result.reason ?? "", /SessionError\(4\)/);
  });

  it("blocks calls when the session rule has expired", () => {
    const mgr = makeManager();
    const result = mgr.testPermission(SAMPLE_RULES, {
      targetContract: "CTOKEN111",
      fnName: "transfer",
      currentLedger: 5001,
      contextRuleType: "CallContract",
    });
    assert.equal(result.allowed, false);
    assert.match(result.reason ?? "", /expired/i);
  });

  it("blocks calls when no rule exists for the target contract", () => {
    const mgr = makeManager();
    const result = mgr.testPermission(SAMPLE_RULES, {
      targetContract: "CUNKNOWN",
      fnName: "transfer",
      currentLedger: 4500,
      contextRuleType: "CallContract",
    });
    assert.equal(result.allowed, false);
    assert.match(result.reason ?? "", /SessionError\(1\)/);
  });

  it("blocks non-CallContract context types", () => {
    const mgr = makeManager();
    const result = mgr.testPermission(SAMPLE_RULES, {
      targetContract: "CTOKEN111",
      fnName: "transfer",
      currentLedger: 4500,
      contextRuleType: "Default",
    });
    assert.equal(result.allowed, false);
    assert.match(result.reason ?? "", /SessionError\(2\)/);
  });
});

// ─── addSession / revokeSessionLocally / pruneExpiredSessions ─────────────────

describe("session state machine", () => {
  it("addSession registers an entry and listSessions returns it", () => {
    const mgr = makeManager();
    const entry = makeEntry({ sessionId: 10 });
    mgr.addSession(entry);
    const list = mgr.listSessions();
    assert.equal(list.length, 1);
    assert.equal(list[0].sessionId, 10);
    assert.equal(list[0].isRevoked, false);
  });

  it("revokeSessionLocally marks the entry as revoked", () => {
    const mgr = makeManager();
    mgr.addSession(makeEntry({ sessionId: 20 }));
    mgr.revokeSessionLocally(20);
    const list = mgr.listSessions();
    assert.equal(list.length, 1);
    assert.equal(list[0].isRevoked, true);
  });

  it("revokeSessionLocally is a no-op for unknown sessionId", () => {
    const mgr = makeManager();
    mgr.addSession(makeEntry({ sessionId: 30 }));
    mgr.revokeSessionLocally(99); // unknown id
    const list = mgr.listSessions();
    assert.equal(list[0].isRevoked, false); // unchanged
  });

  it("pruneExpiredSessions removes entries with validUntilLedger < currentLedger", () => {
    const mgr = makeManager();
    mgr.addSession(makeEntry({ sessionId: 1, validUntilLedger: 100 })); // expires at 100
    mgr.addSession(makeEntry({ sessionId: 2, validUntilLedger: 999 })); // still active

    mgr.pruneExpiredSessions(500); // ledger 500 → first entry is expired

    const list = mgr.listSessions();
    assert.equal(list.length, 1);
    assert.equal(list[0].sessionId, 2);
  });

  it("pruneExpiredSessions removes revoked entries regardless of expiry", () => {
    const mgr = makeManager();
    mgr.addSession(makeEntry({ sessionId: 5, validUntilLedger: 99999 }));
    mgr.revokeSessionLocally(5);
    mgr.pruneExpiredSessions(1); // very early ledger – not expired, but revoked

    assert.equal(mgr.listSessions().length, 0);
  });

  it("pruneExpiredSessions keeps non-revoked entries with no expiry", () => {
    const mgr = makeManager();
    // No validUntilLedger – open-ended session
    mgr.addSession(makeEntry({ sessionId: 6, validUntilLedger: undefined }));
    mgr.pruneExpiredSessions(999999);
    assert.equal(mgr.listSessions().length, 1);
  });

  it("listSessions returns a copy so mutations do not affect internal state", () => {
    const mgr = makeManager();
    mgr.addSession(makeEntry({ sessionId: 7 }));
    const snapshot = mgr.listSessions();
    snapshot.pop();
    assert.equal(mgr.listSessions().length, 1);
  });
});

// ─── storeKeyMaterial / purgeKeyMaterial ──────────────────────────────────────

describe("key material store", () => {
  it("storeKeyMaterial persists and getKeyMaterial retrieves the entry", () => {
    const mgr = makeManager();
    mgr.storeKeyMaterial(1, "GPUBKEY", "SSECRET");
    const km = mgr.getKeyMaterial(1);
    assert.ok(km);
    assert.equal(km.publicKey, "GPUBKEY");
    assert.equal(km.secretKey, "SSECRET");
  });

  it("purgeKeyMaterial removes the key material for the given sessionId", () => {
    const mgr = makeManager();
    mgr.storeKeyMaterial(2, "GPUBKEY2", "SSECRET2");
    mgr.purgeKeyMaterial(2);
    assert.equal(mgr.getKeyMaterial(2), undefined);
  });

  it("purging a non-existent sessionId does not throw", () => {
    const mgr = makeManager();
    assert.doesNotThrow(() => mgr.purgeKeyMaterial(999));
  });

  it("revokeSessionLocally automatically purges key material", () => {
    const mgr = makeManager();
    mgr.addSession(makeEntry({ sessionId: 11 }));
    mgr.storeKeyMaterial(11, "GPUB11", "SSEC11");
    mgr.revokeSessionLocally(11);
    assert.equal(mgr.getKeyMaterial(11), undefined);
  });
});

// ─── generateEphemeralKeypair ─────────────────────────────────────────────────

describe("generateEphemeralKeypair", () => {
  it("returns a valid Stellar public key (starts with G, length 56)", () => {
    const mgr = makeManager();
    const { publicKey } = mgr.generateEphemeralKeypair();
    assert.ok(publicKey.startsWith("G"), `Expected G-address, got: ${publicKey}`);
    assert.equal(publicKey.length, 56);
  });

  it("returns a valid Stellar secret key (starts with S, length 56)", () => {
    const mgr = makeManager();
    const { secretKey } = mgr.generateEphemeralKeypair();
    assert.ok(secretKey.startsWith("S"), `Expected S-seed, got: ${secretKey}`);
    assert.equal(secretKey.length, 56);
  });

  it("generates a unique keypair on each call", () => {
    const mgr = makeManager();
    const kp1 = mgr.generateEphemeralKeypair();
    const kp2 = mgr.generateEphemeralKeypair();
    assert.notEqual(kp1.publicKey, kp2.publicKey);
    assert.notEqual(kp1.secretKey, kp2.secretKey);
  });
});
