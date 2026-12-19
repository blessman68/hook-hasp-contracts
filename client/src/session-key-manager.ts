/**
 * Session Key Manager
 *
 * Framework-agnostic TypeScript module for managing ephemeral session keys
 * in a Latch / Hook-Hasp smart-account context.  Integrates with the SDK's
 * `simulateSessionPolicyCall` for inline, client-side permission pre-checks.
 */

import { Keypair } from "@stellar/stellar-sdk";
import { simulateSessionPolicyCall } from "../../sdk/src/session-simulator.js";
import type {
  SessionPolicyRule,
  SessionSimulationResult,
  SimulatedContractCall,
} from "../../sdk/src/types.js";

// ─── Re-exported SDK types so callers can import everything from one place ───

export type { SessionPolicyRule, SessionSimulationResult, SimulatedContractCall };

// ─── Domain types ────────────────────────────────────────────────────────────

/**
 * A single record in the session-key store, representing one installed
 * session-policy on a particular target contract.
 */
export interface SessionKeyEntry {
  /** Numeric identifier matching the `contextRuleId` on-chain. */
  sessionId: number;
  /** Soroban contract address this session key is scoped to. */
  targetContract: string;
  /** Functions the session key is authorised to call. */
  allowedFns: string[];
  /** Ledger after which the session-policy is considered expired. */
  validUntilLedger?: number;
  /** Unix-ms timestamp when this entry was created locally. */
  createdAt: number;
  /** Whether this session has been revoked locally (pending on-chain removal). */
  isRevoked: boolean;
}

/**
 * Snapshot of all sessions managed by a `SessionKeyManager` instance.
 */
export interface SessionKeyManagerState {
  sessions: SessionKeyEntry[];
}

/**
 * Parameters for creating a new session via `session-policy`.
 * Shape-compatible with `encodeSessionPolicyParams` in `sdk/src/policies.ts`.
 */
export interface SessionAccountParams {
  allowedFns: string[];
  validUntilLedger?: number;
}

// ─── Main class ──────────────────────────────────────────────────────────────

/**
 * `SessionKeyManager` manages the full lifecycle of ephemeral Stellar keypairs
 * used as session keys for a Latch smart account:
 *
 *  1. **Generation** – create a fresh Ed25519 keypair via Stellar's `Keypair`.
 *  2. **Storage**    – hold key material in an in-memory encrypted store
 *                      (represents IndexedDB / sessionStorage in production).
 *  3. **Policy**     – build allowlist params and test permissions client-side.
 *  4. **Lifecycle**  – add, revoke, prune, and list session entries.
 */
export class SessionKeyManager {
  /**
   * In-memory key-material store.  Keys are `sessionId` values; values hold
   * the raw Stellar public/secret keys.  In a production implementation this
   * map would be backed by encrypted IndexedDB or sessionStorage.
   */
  private readonly keyStore: Map<number, { publicKey: string; secretKey: string }> =
    new Map();

  /** All known session entries (active, revoked, and expired). */
  private readonly sessionList: SessionKeyEntry[] = [];

  // ─── Keypair generation ────────────────────────────────────────────────

  /**
   * Generates a fresh ephemeral Ed25519 keypair backed by `crypto.getRandomValues`
   * (via Stellar SDK's `Keypair.random()`).
   *
   * @returns Object containing `publicKey` (Stellar G… address, 56 chars) and
   *          `secretKey` (Stellar S… seed string).
   */
  generateEphemeralKeypair(): { publicKey: string; secretKey: string } {
    const kp = Keypair.random();
    return {
      publicKey: kp.publicKey(),
      secretKey: kp.secret(),
    };
  }

  // ─── Key-material store ────────────────────────────────────────────────

  /**
   * Persists key material for a session.  In production this would encrypt
   * the secret before writing to IndexedDB / sessionStorage.
   *
   * @param sessionId  Numeric session / context-rule identifier.
   * @param publicKey  Stellar public key (G…).
   * @param secretKey  Stellar secret seed (S…).
   */
  storeKeyMaterial(sessionId: number, publicKey: string, secretKey: string): void {
    this.keyStore.set(sessionId, { publicKey, secretKey });
  }

  /**
   * Removes key material for a session, rendering the keypair irrecoverable
   * from this store.
   *
   * @param sessionId  Session to purge.
   */
  purgeKeyMaterial(sessionId: number): void {
    this.keyStore.delete(sessionId);
  }

  /**
   * Retrieves stored key material.  Returns `undefined` if the session has
   * been purged or never stored.
   */
  getKeyMaterial(sessionId: number): { publicKey: string; secretKey: string } | undefined {
    return this.keyStore.get(sessionId);
  }

  // ─── Session-policy helpers ────────────────────────────────────────────

  /**
   * Builds a `SessionAccountParams`-compatible object suitable for passing to
   * `encodeSessionPolicyParams` in `sdk/src/policies.ts`.
   *
   * @param allowedFns      Function names to include in the allowlist.
   * @param validUntilLedger  Optional expiry ledger number.
   */
  buildCreateSessionParams(
    allowedFns: string[],
    validUntilLedger?: number
  ): SessionAccountParams {
    const params: SessionAccountParams = { allowedFns };
    if (validUntilLedger !== undefined) {
      params.validUntilLedger = validUntilLedger;
    }
    return params;
  }

  /**
   * Converts a TTL expressed in minutes to the absolute Stellar ledger number
   * at which the session should expire.
   *
   * Stellar mainnet closes a ledger roughly every 5 seconds, giving ~12 ledgers
   * per minute.
   *
   * @param ttlMinutes       Duration of the session in minutes.
   * @param currentLedger    Current ledger sequence number.
   * @param ledgersPerMinute Ledger closure rate (default 12).
   * @returns Ledger number at which the session expires.
   */
  convertTtlToLedger(
    ttlMinutes: number,
    currentLedger: number,
    ledgersPerMinute = 12
  ): number {
    return currentLedger + Math.floor(ttlMinutes * ledgersPerMinute);
  }

  /**
   * Thin wrapper around `simulateSessionPolicyCall` from the SDK.  Use this
   * to show instant UI feedback (allow / block) before submitting a transaction.
   *
   * @param rules  Array of `SessionPolicyRule` objects describing installed policies.
   * @param call   The contract call to validate.
   * @returns `SessionSimulationResult` with `allowed`, optional `reason`, and
   *          optional `matchedRuleId`.
   */
  testPermission(
    rules: SessionPolicyRule[],
    call: SimulatedContractCall
  ): SessionSimulationResult {
    return simulateSessionPolicyCall(rules, call);
  }

  // ─── Session-list lifecycle ────────────────────────────────────────────

  /**
   * Adds a new session entry to the in-memory list.
   *
   * @param entry  `SessionKeyEntry` to register.
   */
  addSession(entry: SessionKeyEntry): void {
    this.sessionList.push(entry);
  }

  /**
   * Marks a session as revoked locally.  Also purges any stored key material
   * so the secret can no longer be accessed from this store.
   *
   * @param sessionId  ID of the session to revoke.
   */
  revokeSessionLocally(sessionId: number): void {
    for (const entry of this.sessionList) {
      if (entry.sessionId === sessionId) {
        entry.isRevoked = true;
      }
    }
    this.purgeKeyMaterial(sessionId);
  }

  /**
   * Removes sessions from the list that have expired (their `validUntilLedger`
   * is strictly less than `currentLedger`) **and** have already been revoked.
   * Sessions without a `validUntilLedger` are only pruned if explicitly revoked.
   *
   * @param currentLedger  Current ledger sequence used for expiry comparison.
   */
  pruneExpiredSessions(currentLedger: number): void {
    const toRemove = new Set<number>();

    for (let i = 0; i < this.sessionList.length; i++) {
      const entry = this.sessionList[i];
      const expired =
        entry.validUntilLedger !== undefined &&
        currentLedger > entry.validUntilLedger;

      if (expired || entry.isRevoked) {
        toRemove.add(i);
      }
    }

    // Walk backwards to preserve indices while splicing.
    for (let i = this.sessionList.length - 1; i >= 0; i--) {
      if (toRemove.has(i)) {
        this.sessionList.splice(i, 1);
      }
    }
  }

  /**
   * Returns a snapshot of all current session entries (active and revoked,
   * not yet pruned).
   */
  listSessions(): SessionKeyEntry[] {
    return [...this.sessionList];
  }

  /**
   * Returns the current state snapshot.
   */
  getState(): SessionKeyManagerState {
    return { sessions: this.listSessions() };
  }
}
