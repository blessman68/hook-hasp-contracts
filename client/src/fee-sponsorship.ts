/**
 * Gasless sponsored transaction composer integrated with the fee-forwarder contract.
 *
 * Provides pure TypeScript utilities for constructing Soroban authorization trees,
 * managing sponsorship pipeline state, and validating fee quotes before submission.
 * No network calls are made from this module — it is framework-agnostic.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Quote returned by the relayer API before a sponsored transaction is submitted. */
export interface FeeQuote {
  /** Estimated transaction fee in stroops (as a string to avoid precision loss). */
  estimatedFee: string;
  /** Maximum fee the sponsor will cover, in stroops. */
  maxFeeCap: string;
  /** Ledger sequence number after which this quote is no longer valid. */
  quoteExpiryLedger: number;
  /** Stellar address of the relayer executor account. */
  executorAddress: string;
  /** Opaque identifier for this quote, used when submitting to the relayer. */
  quoteId: string;
}

/** Discrete stages of the sponsorship pipeline. */
export type SponsorshipStage =
  | "Idle"
  | "Quoted"
  | "Signed"
  | "Relayed"
  | "Confirmed"
  | "Failed";

/** Snapshot of the sponsorship pipeline at any point in time. */
export interface SponsorshipState {
  stage: SponsorshipStage;
  quote?: FeeQuote;
  txHash?: string;
  error?: string;
  circuitBreakerActive: boolean;
}

/**
 * One node in the nested Soroban SorobanAuthorizationEntry tree.
 * Each entry represents a single sub-invocation that the signer must authorize.
 */
export interface AuthTreeEntry {
  contractId: string;
  fnName: string;
  args: unknown[];
  subInvocations: AuthTreeEntry[];
}

/** How the user pays transaction fees. */
export type FeePaymentMode = "XLM" | "Gasless";

// ---------------------------------------------------------------------------
// FeeSponsorshipComposer
// ---------------------------------------------------------------------------

/**
 * Composes gasless sponsored transactions by building the Soroban authorization
 * tree required by the fee-forwarder contract and managing pipeline state.
 */
export class FeeSponsorshipComposer {
  readonly feeForwarderContractId: string;
  readonly rpcUrl: string;
  readonly networkPassphrase: string;

  constructor(
    feeForwarderContractId: string,
    rpcUrl: string,
    networkPassphrase: string,
  ) {
    this.feeForwarderContractId = feeForwarderContractId;
    this.rpcUrl = rpcUrl;
    this.networkPassphrase = networkPassphrase;
  }

  /**
   * Builds the nested Soroban authorization tree for a sponsored transaction.
   *
   * The tree mirrors the call chain that the fee-forwarder contract executes:
   *   forward()
   *     ├── approve(maxFeeCap, expiryLedger)   — user approves fee token spend
   *     └── <targetFn>(targetArgs...)            — the actual operation
   *
   * @returns Root `AuthTreeEntry` for `forward()`.
   */
  buildAuthTree(params: {
    feeForwarderContractId: string;
    executorAddress: string;
    maxFeeCap: string;
    quoteExpiryLedger: number;
    feeTokenContractId: string;
    targetContractId: string;
    targetFn: string;
    targetArgs: unknown[];
  }): AuthTreeEntry {
    const approveEntry: AuthTreeEntry = {
      contractId: params.feeTokenContractId,
      fnName: "approve",
      args: [params.maxFeeCap, params.quoteExpiryLedger],
      subInvocations: [],
    };

    const targetEntry: AuthTreeEntry = {
      contractId: params.targetContractId,
      fnName: params.targetFn,
      args: params.targetArgs,
      subInvocations: [],
    };

    const forwardEntry: AuthTreeEntry = {
      contractId: params.feeForwarderContractId,
      fnName: "forward",
      args: [
        params.executorAddress,
        params.maxFeeCap,
        params.quoteExpiryLedger,
        params.feeTokenContractId,
        params.targetContractId,
        params.targetFn,
        params.targetArgs,
      ],
      subInvocations: [approveEntry, targetEntry],
    };

    return forwardEntry;
  }

  /**
   * Returns true when the given ledger has reached or passed the quote's expiry.
   * A quote must be re-fetched before submission if this returns true.
   */
  isQuoteExpired(quote: FeeQuote, currentLedger: number): boolean {
    return currentLedger >= quote.quoteExpiryLedger;
  }

  /**
   * Validates that the relayer's estimated fee does not exceed the agreed cap.
   * Fees are compared as BigInt to avoid floating-point rounding on large stroops values.
   */
  validateFeeVsCapEstimate(quote: FeeQuote): { valid: boolean; reason?: string } {
    const estimated = BigInt(quote.estimatedFee);
    const cap = BigInt(quote.maxFeeCap);

    if (estimated > cap) {
      return {
        valid: false,
        reason: "estimated fee exceeds max fee cap",
      };
    }

    return { valid: true };
  }

  /**
   * Returns a new `SponsorshipState` with the given stage applied.
   * The original state object is never mutated.
   */
  transitionStage(
    state: SponsorshipState,
    newStage: SponsorshipStage,
    extra?: Partial<SponsorshipState>,
  ): SponsorshipState {
    return {
      ...state,
      ...extra,
      stage: newStage,
    };
  }

  /**
   * Returns true when the error message indicates the fee-forwarder circuit breaker
   * has been tripped (contract paused or explicitly circuit-broken).
   */
  detectCircuitBreakerTrip(errorMessage: string): boolean {
    return /circuit_breaker|paused/i.test(errorMessage);
  }

  /**
   * Returns a Stellar Expert explorer URL for a confirmed transaction hash.
   *
   * @param txHash   - Hex or base64 transaction hash.
   * @param network  - `"testnet"` or `"mainnet"`.
   */
  formatStellarExpertLink(
    txHash: string,
    network: "testnet" | "mainnet",
  ): string {
    return `https://stellar.expert/explorer/${network}/tx/${txHash}`;
  }

  /**
   * Pure simulation of the full sponsorship pipeline.
   *
   * Builds the authorization tree and determines which pipeline stages would be
   * reached given the current ledger. No network calls are made.
   *
   * - If the quote is still valid: stages advance through `Quoted → Signed → Relayed → Confirmed`.
   * - If the quote has already expired: stages collapse to `["Failed"]`.
   */
  simulateSponsorshipPipeline(params: {
    quote: FeeQuote;
    currentLedger: number;
    feeTokenContractId: string;
    targetContractId: string;
    targetFn: string;
    targetArgs: unknown[];
  }): { authTree: AuthTreeEntry; stages: SponsorshipStage[] } {
    const authTree = this.buildAuthTree({
      feeForwarderContractId: this.feeForwarderContractId,
      executorAddress: params.quote.executorAddress,
      maxFeeCap: params.quote.maxFeeCap,
      quoteExpiryLedger: params.quote.quoteExpiryLedger,
      feeTokenContractId: params.feeTokenContractId,
      targetContractId: params.targetContractId,
      targetFn: params.targetFn,
      targetArgs: params.targetArgs,
    });

    const stages: SponsorshipStage[] = this.isQuoteExpired(
      params.quote,
      params.currentLedger,
    )
      ? ["Failed"]
      : ["Quoted", "Signed", "Relayed", "Confirmed"];

    return { authTree, stages };
  }
}
