// Integration tests against Solana devnet (run: npm test).
// Covers the happy path with a two-winner proportional split, plus the
// failure cases: claim before resolve, buy after resolve, double claim,
// loser claim, resolve by a non-authority, zero-amount buy.
const {
  loadProgramId,
  createMarketIx,
  buyIx,
  resolveIx,
  claimIx,
  sendTx,
  sendTxExpectError,
  confirmHttp,
  fundAccount,
  balance,
  readMarket,
  LAMPORTS_PER_SOL,
  Keypair,
  SystemProgram,
  Transaction,
  connection,
} = require("./lib");

const L = LAMPORTS_PER_SOL;
let passed = 0;
let failed = 0;

function check(name, cond, extra = "") {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name} ${extra}`);
  }
}

async function fund(from, to, sol) {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports: Math.round(sol * L),
    })
  );
  const sig = await connection.sendTransaction(tx, [from]);
  await confirmHttp(sig);
  return sig;
}

(async () => {
  const programId = loadProgramId();
  console.log("Prediction market integration tests — devnet");
  console.log("Program:", programId.toBase58(), "\n");

  const authority = Keypair.generate();
  await fundAccount(authority.publicKey, 1.9);

  const eve = Keypair.generate();
  const frank = Keypair.generate();
  const grace = Keypair.generate();
  const mallory = Keypair.generate();
  await fund(authority, eve.publicKey, 0.62);
  await fund(authority, frank.publicKey, 0.35);
  await fund(authority, grace.publicKey, 0.55);
  await fund(authority, mallory.publicKey, 0.05);

  // ---- Market A: claim before resolve must fail ----
  const idA = Math.floor(Math.random() * 1_000_000_000);
  const a = createMarketIx(programId, authority.publicKey, idA, "Test market A: claim before resolve?");
  await sendTx([a.ix], [authority]);
  const eveBuyA = buyIx(programId, eve.publicKey, a.market, a.vault, 1, 0.1 * L);
  await sendTx([eveBuyA.ix], [eve]);

  const earlyClaimErr = await sendTxExpectError(
    [claimIx(programId, eve.publicKey, a.market, a.vault)],
    [eve]
  );
  check("claim before resolve is rejected", !!earlyClaimErr);

  // ---- Non-authority resolve must fail ----
  const badResolveErr = await sendTxExpectError(
    [resolveIx(programId, mallory.publicKey, a.market, true)],
    [mallory]
  );
  check("resolve by non-authority is rejected", !!badResolveErr);

  // Resolve properly, then buy after resolve must fail
  await sendTx([resolveIx(programId, authority.publicKey, a.market, true)], [authority]);
  const lateBuy = buyIx(programId, frank.publicKey, a.market, a.vault, 1, 0.05 * L);
  const lateBuyErr = await sendTxExpectError([lateBuy.ix], [frank]);
  check("buy after resolve is rejected", !!lateBuyErr);

  // Eve was the only YES buyer in market A: she takes the whole 0.1 pool back
  const eveBefore = await balance(eve.publicKey);
  await sendTx([claimIx(programId, eve.publicKey, a.market, a.vault)], [eve]);
  const eveAfter = await balance(eve.publicKey);
  check(
    "sole winner claim pays out (~0.1 SOL minus fee)",
    eveAfter - eveBefore > 0.09,
    `got ${(eveAfter - eveBefore).toFixed(4)}`
  );

  // Double claim must fail
  const doubleErr = await sendTxExpectError(
    [claimIx(programId, eve.publicKey, a.market, a.vault)],
    [eve]
  );
  check("double claim is rejected", !!doubleErr);

  // ---- Market B: two winners split proportionally ----
  const idB = Math.floor(Math.random() * 1_000_000_000);
  const b = createMarketIx(programId, authority.publicKey, idB, "Test market B: two winners split?");
  await sendTx([b.ix], [authority]);
  // Eve YES 0.2, Frank YES 0.2, Grace NO 0.4 -> total 0.8, YES pool 0.4
  await sendTx([buyIx(programId, eve.publicKey, b.market, b.vault, 1, 0.2 * L).ix], [eve]);
  await sendTx([buyIx(programId, frank.publicKey, b.market, b.vault, 1, 0.2 * L).ix], [frank]);
  await sendTx([buyIx(programId, grace.publicKey, b.market, b.vault, 0, 0.4 * L).ix], [grace]);

  const st = await readMarket(b.market);
  check(
    "market B pools recorded (yes 0.4 / no 0.4)",
    Math.abs(st.yesPoolSol - 0.4) < 1e-9 && Math.abs(st.noPoolSol - 0.4) < 1e-9,
    JSON.stringify(st)
  );

  // Zero-amount buy must fail (before resolve)
  const zeroBuy = buyIx(programId, eve.publicKey, b.market, b.vault, 1, 0);
  const zeroErr = await sendTxExpectError([zeroBuy.ix], [eve]);
  check("zero-amount buy is rejected", !!zeroErr);

  await sendTx([resolveIx(programId, authority.publicKey, b.market, true)], [authority]);

  const eveB0 = await balance(eve.publicKey);
  await sendTx([claimIx(programId, eve.publicKey, b.market, b.vault)], [eve]);
  const eveB1 = await balance(eve.publicKey);
  check(
    "winner 1 gets proportional share (~0.4 SOL)",
    eveB1 - eveB0 > 0.39 && eveB1 - eveB0 < 0.41,
    `got ${(eveB1 - eveB0).toFixed(4)}`
  );

  const frankB0 = await balance(frank.publicKey);
  await sendTx([claimIx(programId, frank.publicKey, b.market, b.vault)], [frank]);
  const frankB1 = await balance(frank.publicKey);
  check(
    "winner 2 gets proportional share (~0.4 SOL)",
    frankB1 - frankB0 > 0.39 && frankB1 - frankB0 < 0.41,
    `got ${(frankB1 - frankB0).toFixed(4)}`
  );

  // Loser claim must fail
  const graceErr = await sendTxExpectError(
    [claimIx(programId, grace.publicKey, b.market, b.vault)],
    [grace]
  );
  check("loser claim is rejected", !!graceErr);

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error("TEST RUN FAILED:", e);
  process.exit(1);
});
