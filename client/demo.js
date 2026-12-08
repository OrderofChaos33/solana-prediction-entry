// Full lifecycle demo against Solana devnet:
// create market -> buy YES/NO with devnet SOL -> authority resolves ->
// winner claims the proportional share of the whole pool.
// Prints every transaction signature and writes demo-output.json.
const fs = require("fs");
const path = require("path");
const {
  connection,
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
} = require("./lib");

const L = LAMPORTS_PER_SOL;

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
  console.log("Program:", programId.toBase58());
  console.log("Cluster: devnet\n");

  const out = { programId: programId.toBase58(), cluster: "devnet", steps: {} };

  // Fresh throwaway devnet keypairs
  const authority = Keypair.generate();
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  out.accounts = {
    authority: authority.publicKey.toBase58(),
    alice: alice.publicKey.toBase58(),
    bob: bob.publicKey.toBase58(),
  };
  console.log("Authority:", out.accounts.authority);
  console.log("Alice:    ", out.accounts.alice);
  console.log("Bob:      ", out.accounts.bob);

  console.log("\nFunding authority from the funder wallet (1.3 SOL)...");
  out.steps.fundAuthority = await fundAccount(authority.publicKey, 1.3);
  console.log("Authority balance:", await balance(authority.publicKey), "SOL");
  await fund(authority, alice.publicKey, 0.65);
  await fund(authority, bob.publicKey, 0.4);
  console.log("Alice balance:", await balance(alice.publicKey), "SOL");
  console.log("Bob balance:  ", await balance(bob.publicKey), "SOL");

  // 1. Create the market
  const marketId = Math.floor(Math.random() * 1_000_000_000);
  const question = "Will SOL close above $200 on Dec 31, 2026?";
  const { ix: createIx, market, vault } = createMarketIx(
    programId,
    authority.publicKey,
    marketId,
    question
  );
  out.market = market.toBase58();
  out.vault = vault.toBase58();
  out.steps.createMarket = await sendTx([createIx], [authority]);
  console.log("\n1) Market created:", out.market);
  console.log("   tx:", out.steps.createMarket);
  console.log("   state:", JSON.stringify(await readMarket(market)));

  // 2. Buys: Alice YES 0.40, Bob NO 0.25, Alice NO 0.10 (hedge)
  const buy1 = buyIx(programId, alice.publicKey, market, vault, 1, 0.4 * L);
  out.steps.aliceBuyYes = await sendTx([buy1.ix], [alice]);
  console.log("\n2) Alice buys YES 0.40 SOL");
  console.log("   tx:", out.steps.aliceBuyYes);

  const buy2 = buyIx(programId, bob.publicKey, market, vault, 0, 0.25 * L);
  out.steps.bobBuyNo = await sendTx([buy2.ix], [bob]);
  console.log("3) Bob buys NO 0.25 SOL");
  console.log("   tx:", out.steps.bobBuyNo);

  const buy3 = buyIx(programId, alice.publicKey, market, vault, 0, 0.1 * L);
  out.steps.aliceBuyNo = await sendTx([buy3.ix], [alice]);
  console.log("4) Alice buys NO 0.10 SOL (hedge)");
  console.log("   tx:", out.steps.aliceBuyNo);
  console.log("   state:", JSON.stringify(await readMarket(market)));

  // 3. Resolve: YES wins
  out.steps.resolve = await sendTx(
    [resolveIx(programId, authority.publicKey, market, true)],
    [authority]
  );
  console.log("\n5) Authority resolves: YES wins");
  console.log("   tx:", out.steps.resolve);
  console.log("   state:", JSON.stringify(await readMarket(market)));

  // 4. Alice claims: her 0.40 YES of a 0.40 YES pool -> whole 0.75 SOL pool
  const aliceBefore = await balance(alice.publicKey);
  out.steps.aliceClaim = await sendTx(
    [claimIx(programId, alice.publicKey, market, vault)],
    [alice]
  );
  const aliceAfter = await balance(alice.publicKey);
  console.log("\n6) Alice claims her winnings");
  console.log("   tx:", out.steps.aliceClaim);
  console.log(
    `   Alice received ~${(aliceAfter - aliceBefore).toFixed(4)} SOL (0.75 pool minus tx fee)`
  );
  out.results = {
    aliceReceivedApproxSol: +(aliceAfter - aliceBefore).toFixed(6),
    expectedPoolSol: 0.75,
  };

  // 5. Bob (loser) tries to claim -> must fail with NothingToClaim (custom 4)
  const bobErr = await sendTxExpectError(
    [claimIx(programId, bob.publicKey, market, vault)],
    [bob]
  );
  out.steps.bobClaimError = bobErr ? "failed as expected" : "UNEXPECTED SUCCESS";
  console.log("\n7) Bob (loser) claim attempt:", out.steps.bobClaimError);
  if (bobErr) console.log("   error excerpt:", bobErr.slice(0, 220));

  const finalPath = path.join(__dirname, "demo-output.json");
  fs.writeFileSync(finalPath, JSON.stringify(out, null, 2));
  console.log("\nDemo complete. Record written to", finalPath);
})().catch((e) => {
  console.error("DEMO FAILED:", e);
  process.exit(1);
});
