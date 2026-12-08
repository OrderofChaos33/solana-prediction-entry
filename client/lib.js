// Shared helpers for the SINCOR prediction-market devnet client.
// Devnet ONLY. All keypairs used here are fresh throwaway devnet keys.
const fs = require("fs");
const path = require("path");
const {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");

const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const connection = new Connection(RPC_URL, "confirmed");

const CONFIG_PATH = path.join(__dirname, "config.json");

function loadProgramId() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  return new PublicKey(cfg.programId);
}

// ---------- PDA helpers ----------
function marketPda(programId, authority, marketId) {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64LE(BigInt(marketId));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), idBuf],
    programId
  );
}
function vaultPda(programId, market) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), market.toBuffer()],
    programId
  );
}
function positionPda(programId, market, user) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), user.toBuffer()],
    programId
  );
}

// ---------- instruction builders ----------
function createMarketIx(programId, authority, marketId, question) {
  const [market, marketBump] = marketPda(programId, authority, marketId);
  const [vault, vaultBump] = vaultPda(programId, market);
  const q = Buffer.from(question, "utf8");
  const data = Buffer.alloc(1 + 8 + 1 + 1 + 2 + q.length);
  let o = 0;
  data.writeUInt8(0, o); o += 1;
  data.writeBigUInt64LE(BigInt(marketId), o); o += 8;
  data.writeUInt8(marketBump, o); o += 1;
  data.writeUInt8(vaultBump, o); o += 1;
  data.writeUInt16LE(q.length, o); o += 2;
  q.copy(data, o);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return { ix, market, vault };
}

function buyIx(programId, user, market, vault, side, amountLamports) {
  const [position, positionBump] = positionPda(programId, market, user);
  const data = Buffer.alloc(1 + 1 + 8 + 1);
  data.writeUInt8(1, 0);
  data.writeUInt8(side, 1); // 1 = YES, 0 = NO
  data.writeBigUInt64LE(BigInt(amountLamports), 2);
  data.writeUInt8(positionBump, 10);
  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return { ix, position };
}

function resolveIx(programId, authority, market, outcomeYes) {
  const data = Buffer.from([2, outcomeYes ? 1 : 0]);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true },
    ],
    data,
  });
}

function claimIx(programId, user, market, vault) {
  const [position] = positionPda(programId, market, user);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([3]),
  });
}

// ---------- tx helpers ----------
// HTTP-polling confirmation. This sandbox's egress proxy breaks the
// WebSocket connection web3.js confirmTransaction relies on (TLS
// "wrong version number" on wss), so confirmations are polled over
// plain HTTPS RPC instead. Semantics match: resolves on confirmed,
// throws on on-chain error or timeout.
async function confirmHttp(sig, timeoutMs = 90000) {
  const start = Date.now();
  for (;;) {
    const { value } = await connection.getSignatureStatuses([sig], {
      searchTransactionHistory: true,
    });
    const st = value && value[0];
    if (st) {
      if (st.err) {
        throw new Error(
          "Transaction failed on-chain: " + JSON.stringify(st.err) + " sig " + sig
        );
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        return st;
      }
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error("HTTP confirm timeout (90s) for signature " + sig);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function sendTx(ixs, signers, payer) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer || signers[0].publicKey;
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.sign(...signers);
  const sig = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
  });
  await confirmHttp(sig);
  return sig;
}

/// Send expecting failure; returns the error message (or null if it succeeded).
async function sendTxExpectError(ixs, signers, payer) {
  try {
    await sendTx(ixs, signers, payer);
    return null;
  } catch (e) {
    return (e && (e.message || String(e))) + " " + JSON.stringify(e.logs || "");
  }
}

/// Funding model: the public RPC faucet is closed on devnet (HTTP 410), so
/// all demo/test accounts are funded by transfers from ONE funder wallet
/// (a fresh throwaway devnet keypair). Point FUNDER_KEYPAIR_PATH at its
/// keypair JSON; the funder itself is topped up with devnet SOL obtained
/// via the proof-of-work faucet (devnet-pow) / web faucet.
function loadFunder() {
  const p =
    process.env.FUNDER_KEYPAIR_PATH ||
    path.join(__dirname, "..", "..", "..", "solana-tools", "keys", "deployer.json");
  const secret = JSON.parse(fs.readFileSync(p, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

/// Transfer `sol` from the funder wallet to `pubkey`; returns the signature.
async function fundAccount(pubkey, sol) {
  const funder = loadFunder();
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: funder.publicKey,
      toPubkey: pubkey,
      lamports: Math.round(sol * LAMPORTS_PER_SOL),
    })
  );
  const sig = await connection.sendTransaction(tx, [funder]);
  await confirmHttp(sig);
  return sig;
}

async function balance(pubkey) {
  return (await connection.getBalance(pubkey)) / LAMPORTS_PER_SOL;
}

async function readMarket(market) {
  const info = await connection.getAccountInfo(market);
  if (!info) return null;
  const d = info.data;
  const qLen = d.readUInt16LE(60);
  return {
    authority: new PublicKey(d.subarray(0, 32)).toBase58(),
    marketId: Number(d.readBigUInt64LE(32)),
    yesPoolSol: Number(d.readBigUInt64LE(40)) / LAMPORTS_PER_SOL,
    noPoolSol: Number(d.readBigUInt64LE(48)) / LAMPORTS_PER_SOL,
    resolved: d[56] === 1,
    outcomeYes: d[57] === 1,
    question: d.subarray(62, 62 + qLen).toString("utf8"),
  };
}

module.exports = {
  connection,
  loadProgramId,
  marketPda,
  vaultPda,
  positionPda,
  createMarketIx,
  buyIx,
  resolveIx,
  claimIx,
  sendTx,
  sendTxExpectError,
  confirmHttp,
  loadFunder,
  fundAccount,
  balance,
  readMarket,
  LAMPORTS_PER_SOL,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
};
