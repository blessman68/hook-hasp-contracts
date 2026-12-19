/**
 * Unit tests for FeeSponsorshipComposer.
 *
 * Run with: npm test  (from client/)
 * Uses Node's built-in test runner (node:test) and strict assertions (node:assert/strict).
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  FeeSponsorshipComposer,
  type FeeQuote,
  type SponsorshipState,
} from "../src/fee-sponsorship.js";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const FEE_FORWARDER_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const FEE_TOKEN_ID = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBS5H";
const TARGET_CONTRACT_ID = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCS6I";
const EXECUTOR_ADDRESS = "GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDVSHM";

function makeComposer(): FeeSponsorshipComposer {
  return new FeeSponsorshipComposer(
    FEE_FORWARDER_ID,
    "https://soroban-testnet.stellar.org",
    "Test SDF Network ; September 2015",
  );
}

function makeQuote(overrides: Partial<FeeQuote> = {}): FeeQuote {
  return {
    estimatedFee: "1000",
    maxFeeCap: "2000",
    quoteExpiryLedger: 500,
    executorAddress: EXECUTOR_ADDRESS,
    quoteId: "quote-abc-123",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// buildAuthTree — structure
// ---------------------------------------------------------------------------

test("buildAuthTree: root fn is 'forward'", () => {
  const composer = makeComposer();
  const root = composer.buildAuthTree({
    feeForwarderContractId: FEE_FORWARDER_ID,
    executorAddress: EXECUTOR_ADDRESS,
    maxFeeCap: "2000",
    quoteExpiryLedger: 500,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "transfer",
    targetArgs: ["alice", "bob", "100"],
  });

  assert.equal(root.fnName, "forward");
  assert.equal(root.contractId, FEE_FORWARDER_ID);
});

test("buildAuthTree: first sub-invocation fn is 'approve'", () => {
  const composer = makeComposer();
  const root = composer.buildAuthTree({
    feeForwarderContractId: FEE_FORWARDER_ID,
    executorAddress: EXECUTOR_ADDRESS,
    maxFeeCap: "2000",
    quoteExpiryLedger: 500,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "transfer",
    targetArgs: ["alice", "bob", "100"],
  });

  assert.equal(root.subInvocations.length, 2);
  assert.equal(root.subInvocations[0].fnName, "approve");
  assert.equal(root.subInvocations[0].contractId, FEE_TOKEN_ID);
});

test("buildAuthTree: second sub-invocation fn matches targetFn", () => {
  const composer = makeComposer();
  const root = composer.buildAuthTree({
    feeForwarderContractId: FEE_FORWARDER_ID,
    executorAddress: EXECUTOR_ADDRESS,
    maxFeeCap: "2000",
    quoteExpiryLedger: 500,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "transfer",
    targetArgs: ["alice", "bob", "100"],
  });

  assert.equal(root.subInvocations[1].fnName, "transfer");
  assert.equal(root.subInvocations[1].contractId, TARGET_CONTRACT_ID);
  assert.deepEqual(root.subInvocations[1].args, ["alice", "bob", "100"]);
});

test("buildAuthTree: approve args include maxFeeCap and quoteExpiryLedger", () => {
  const composer = makeComposer();
  const root = composer.buildAuthTree({
    feeForwarderContractId: FEE_FORWARDER_ID,
    executorAddress: EXECUTOR_ADDRESS,
    maxFeeCap: "9999",
    quoteExpiryLedger: 750,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "stake",
    targetArgs: [],
  });

  const approve = root.subInvocations[0];
  assert.equal(approve.args[0], "9999");
  assert.equal(approve.args[1], 750);
});

// ---------------------------------------------------------------------------
// isQuoteExpired
// ---------------------------------------------------------------------------

test("isQuoteExpired: returns false when currentLedger is below expiryLedger", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 500 });
  assert.equal(composer.isQuoteExpired(quote, 499), false);
});

test("isQuoteExpired: returns true when currentLedger equals expiryLedger", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 500 });
  assert.equal(composer.isQuoteExpired(quote, 500), true);
});

test("isQuoteExpired: returns true when currentLedger exceeds expiryLedger", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 500 });
  assert.equal(composer.isQuoteExpired(quote, 501), true);
});

// ---------------------------------------------------------------------------
// validateFeeVsCapEstimate
// ---------------------------------------------------------------------------

test("validateFeeVsCapEstimate: valid when estimatedFee equals maxFeeCap", () => {
  const composer = makeComposer();
  const result = composer.validateFeeVsCapEstimate(
    makeQuote({ estimatedFee: "2000", maxFeeCap: "2000" }),
  );
  assert.equal(result.valid, true);
  assert.equal(result.reason, undefined);
});

test("validateFeeVsCapEstimate: valid when estimatedFee is below maxFeeCap", () => {
  const composer = makeComposer();
  const result = composer.validateFeeVsCapEstimate(
    makeQuote({ estimatedFee: "1000", maxFeeCap: "2000" }),
  );
  assert.equal(result.valid, true);
});

test("validateFeeVsCapEstimate: invalid when estimatedFee exceeds maxFeeCap", () => {
  const composer = makeComposer();
  const result = composer.validateFeeVsCapEstimate(
    makeQuote({ estimatedFee: "3000", maxFeeCap: "2000" }),
  );
  assert.equal(result.valid, false);
  assert.equal(result.reason, "estimated fee exceeds max fee cap");
});

// ---------------------------------------------------------------------------
// transitionStage — immutable update
// ---------------------------------------------------------------------------

test("transitionStage: returns new state with correct stage", () => {
  const composer = makeComposer();
  const initial: SponsorshipState = {
    stage: "Idle",
    circuitBreakerActive: false,
  };
  const next = composer.transitionStage(initial, "Quoted");
  assert.equal(next.stage, "Quoted");
});

test("transitionStage: original state is not mutated", () => {
  const composer = makeComposer();
  const initial: SponsorshipState = {
    stage: "Idle",
    circuitBreakerActive: false,
  };
  composer.transitionStage(initial, "Quoted");
  assert.equal(initial.stage, "Idle");
});

test("transitionStage: merges extra fields into new state", () => {
  const composer = makeComposer();
  const initial: SponsorshipState = {
    stage: "Relayed",
    circuitBreakerActive: false,
  };
  const next = composer.transitionStage(initial, "Confirmed", {
    txHash: "deadbeef",
  });
  assert.equal(next.stage, "Confirmed");
  assert.equal(next.txHash, "deadbeef");
  assert.equal(next.circuitBreakerActive, false);
});

test("transitionStage: extra fields do not overwrite stage", () => {
  const composer = makeComposer();
  const initial: SponsorshipState = { stage: "Idle", circuitBreakerActive: false };
  // Passing a conflicting stage in extra should be overridden by newStage parameter
  const next = composer.transitionStage(initial, "Signed", {
    stage: "Failed" as never,
  });
  assert.equal(next.stage, "Signed");
});

// ---------------------------------------------------------------------------
// detectCircuitBreakerTrip
// ---------------------------------------------------------------------------

test("detectCircuitBreakerTrip: returns true for 'circuit_breaker tripped'", () => {
  const composer = makeComposer();
  assert.equal(composer.detectCircuitBreakerTrip("circuit_breaker tripped"), true);
});

test("detectCircuitBreakerTrip: returns true for 'token paused'", () => {
  const composer = makeComposer();
  assert.equal(composer.detectCircuitBreakerTrip("token paused"), true);
});

test("detectCircuitBreakerTrip: returns true for mixed-case 'CIRCUIT_BREAKER'", () => {
  const composer = makeComposer();
  assert.equal(composer.detectCircuitBreakerTrip("CIRCUIT_BREAKER active"), true);
});

test("detectCircuitBreakerTrip: returns true for mixed-case 'Paused'", () => {
  const composer = makeComposer();
  assert.equal(composer.detectCircuitBreakerTrip("Contract is Paused"), true);
});

test("detectCircuitBreakerTrip: returns false for unrelated errors", () => {
  const composer = makeComposer();
  assert.equal(composer.detectCircuitBreakerTrip("insufficient balance"), false);
});

test("detectCircuitBreakerTrip: returns false for empty string", () => {
  const composer = makeComposer();
  assert.equal(composer.detectCircuitBreakerTrip(""), false);
});

// ---------------------------------------------------------------------------
// formatStellarExpertLink
// ---------------------------------------------------------------------------

test("formatStellarExpertLink: testnet URL is well-formed", () => {
  const composer = makeComposer();
  const url = composer.formatStellarExpertLink("abc123", "testnet");
  assert.equal(url, "https://stellar.expert/explorer/testnet/tx/abc123");
});

test("formatStellarExpertLink: mainnet URL is well-formed", () => {
  const composer = makeComposer();
  const url = composer.formatStellarExpertLink("deadbeef", "mainnet");
  assert.equal(url, "https://stellar.expert/explorer/mainnet/tx/deadbeef");
});

// ---------------------------------------------------------------------------
// simulateSponsorshipPipeline — quote expiration state machine
// ---------------------------------------------------------------------------

test("simulateSponsorshipPipeline: valid quote produces Confirmed pipeline", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 500 });
  const { stages } = composer.simulateSponsorshipPipeline({
    quote,
    currentLedger: 400,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "transfer",
    targetArgs: ["alice", "bob", "50"],
  });

  assert.deepEqual(stages, ["Quoted", "Signed", "Relayed", "Confirmed"]);
});

test("simulateSponsorshipPipeline: expired quote produces Failed pipeline", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 500 });
  const { stages } = composer.simulateSponsorshipPipeline({
    quote,
    currentLedger: 500,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "transfer",
    targetArgs: [],
  });

  assert.deepEqual(stages, ["Failed"]);
});

test("simulateSponsorshipPipeline: auth tree is always returned, even for expired quote", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 100 });
  const { authTree, stages } = composer.simulateSponsorshipPipeline({
    quote,
    currentLedger: 999,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "stake",
    targetArgs: ["100"],
  });

  assert.equal(stages[0], "Failed");
  assert.equal(authTree.fnName, "forward");
  assert.equal(authTree.subInvocations.length, 2);
});

test("simulateSponsorshipPipeline: auth tree uses composer's feeForwarderContractId", () => {
  const composer = makeComposer();
  const quote = makeQuote({ quoteExpiryLedger: 1000 });
  const { authTree } = composer.simulateSponsorshipPipeline({
    quote,
    currentLedger: 1,
    feeTokenContractId: FEE_TOKEN_ID,
    targetContractId: TARGET_CONTRACT_ID,
    targetFn: "vote",
    targetArgs: [true],
  });

  assert.equal(authTree.contractId, FEE_FORWARDER_ID);
});
