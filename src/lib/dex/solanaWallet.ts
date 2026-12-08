import {
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  SOL_MINT,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "./presets";
import type { DexPosition } from "./types";

const LAMPORTS_PER_SOL = 1_000_000_000;
const SPL_CLOSE_ACCOUNT_OPCODE = 9;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const UNSIGNED_INTEGER_RE = /^\d+$/;

const SUPPORTED_TOKEN_PROGRAMS = new Set<string>([
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
]);

/**
 * Token-2022 account/mint extensions that cannot be safely closed with a plain
 * single-instruction CloseAccount transaction.
 */
const NON_CLOSABLE_EXTENSIONS = new Set<string>([
  "confidentialTransferAccount",
  "confidentialTransferFeeAmount",
  "confidentialMintBurn",
  "nonTransferable",
  "nonTransferableAccount",
  "transferHook",
  "transferHookAccount",
  "permanentDelegate",
  "pausableAccount",
]);

export interface BurnerKeypairLoadResult {
  configured: boolean;
  keypair: Keypair | null;
  publicKey: string | null;
  error?: string;
}

export interface SignedTransactionResult {
  signedBase64: string;
  signature: string;
}

export interface ConfirmedSwapTokenBalanceEntry {
  accountIndex?: number;
  owner?: string;
  mint?: string;
  programId?: string;
  uiTokenAmount?: {
    amount?: string;
    decimals?: number;
    uiAmount?: number | null;
    uiAmountString?: string;
  };
}

export type TransactionAccountKeyEntry =
  | string
  | { pubkey: string | { toBase58: () => string } }
  | { toBase58: () => string };

export interface ConfirmedSwapTxResult {
  meta?: {
    err?: unknown;
    preBalances?: number[];
    postBalances?: number[];
    fee?: number;
    preTokenBalances?: ConfirmedSwapTokenBalanceEntry[];
    postTokenBalances?: ConfirmedSwapTokenBalanceEntry[];
    loadedAddresses?: {
      writable?: TransactionAccountKeyEntry[];
      readonly?: TransactionAccountKeyEntry[];
    };
  } | null;
  transaction?: {
    message?: {
      accountKeys?: TransactionAccountKeyEntry[];
      staticAccountKeys?: TransactionAccountKeyEntry[];
    };
  } | null;
}

export interface ParsedSwapBalances {
  netSolDeltaSol: number;
  feeSol: number;
  tokenDeltaRaw: string;
  postTokenAmountRaw: string;
}

export interface Token2022ExtensionDescriptor {
  extension?: string;
  state?: Record<string, unknown>;
}

export type AtaExtensionEntry = string | Token2022ExtensionDescriptor;

export interface AtaSafetyCheckInput {
  mint: string;
  amountRaw: string;
  tokenProgramId: string;
  extensions?: ReadonlyArray<AtaExtensionEntry>;
}

export interface EmptyClosableAta {
  ataAddress: string;
  mint: string;
  tokenProgramId: string;
}

export type LiveReconcileAction =
  | "UNCHANGED"
  | "UPDATE_BALANCE"
  | "MARK_EXTERNALLY_CLOSED"
  | "RESUME_PENDING_TX";

export interface LivePositionReconciliationResult {
  positionId: string;
  action: LiveReconcileAction;
  onChainAmountRaw?: string;
  ataAddress?: string;
  tokenProgramId?: string;
  note: string;
}

interface ParsedRpcTokenAccount {
  ataAddress: string;
  mint: string;
  owner: string;
  amountRaw: string;
  tokenProgramId: string;
  extensions: AtaExtensionEntry[];
}

function parseNonNegativeBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") {
    return value >= 0n ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!UNSIGNED_INTEGER_RE.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}

function extractAccountKeyString(
  entry: TransactionAccountKeyEntry
): string | null {
  if (typeof entry === "string") {
    return entry;
  }
  if (entry && typeof entry === "object") {
    if ("pubkey" in entry) {
      if (typeof entry.pubkey === "string") {
        return entry.pubkey;
      }
      if (
        entry.pubkey &&
        typeof entry.pubkey === "object" &&
        typeof entry.pubkey.toBase58 === "function"
      ) {
        return entry.pubkey.toBase58();
      }
    }
    if ("toBase58" in entry && typeof entry.toBase58 === "function") {
      return entry.toBase58();
    }
  }
  return null;
}

function redactRpcUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "[invalid-rpc-url]";
  }
}

/** Reads a wallet SOL balance (public data). Errors never include the RPC api-key. */
export async function fetchWalletSolBalance(
  rpcUrl: string,
  walletPubkey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 6_000
): Promise<number> {
  const label = redactRpcUrl(rpcUrl);
  let res: Response;
  try {
    res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getBalance",
        params: [walletPubkey, { commitment: "confirmed" }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(`RPC getBalance (${label}) gagal dihubungi atau timeout.`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`RPC getBalance (${label}) gagal (HTTP ${res.status}).`);
  }
  const payload = (await res.json().catch(() => null)) as {
    result?: { value?: unknown };
  } | null;
  const lamports = payload?.result?.value;
  if (typeof lamports !== "number" || !Number.isFinite(lamports) || lamports < 0) {
    throw new Error(`RPC getBalance (${label}) mengembalikan respons tidak valid.`);
  }
  return Math.round((lamports / LAMPORTS_PER_SOL) * 1e9) / 1e9;
}

function parsePublicKeyStrict(value: string, label: string): PublicKey {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} tidak boleh kosong.`);
  }
  try {
    return new PublicKey(value.trim());
  } catch {
    throw new Error(`${label} bukan alamat public key Solana yang valid.`);
  }
}

/**
 * Loads the dedicated burner wallet keypair strictly from `env.SOLANA_BOT_PRIVATE_KEY`.
 * Supports either a 64-byte base58 string or a JSON array of 64 integers (0..255).
 * Never throws uncaught errors and NEVER echoes secret key material in errors.
 */
export function loadBurnerKeypairFromEnv(
  env: Partial<NodeJS.ProcessEnv> | Record<string, string | undefined> = process.env
): BurnerKeypairLoadResult {
  const rawValue = env?.SOLANA_BOT_PRIVATE_KEY;
  if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
    return {
      configured: false,
      keypair: null,
      publicKey: null,
    };
  }

  const trimmed = rawValue.trim();
  let secretBytes: Uint8Array;

  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        configured: false,
        keypair: null,
        publicKey: null,
        error:
          "SOLANA_BOT_PRIVATE_KEY berformat JSON tidak valid; gunakan array JSON 64 angka (0-255) atau string base58 64-byte.",
      };
    }

    if (
      !Array.isArray(parsed) ||
      parsed.length !== 64 ||
      !parsed.every(
        (item) =>
          typeof item === "number" &&
          Number.isInteger(item) &&
          item >= 0 &&
          item <= 255
      )
    ) {
      return {
        configured: false,
        keypair: null,
        publicKey: null,
        error:
          "SOLANA_BOT_PRIVATE_KEY array JSON harus berisi tepat 64 bilangan bulat (0-255).",
      };
    }

    secretBytes = Uint8Array.from(parsed);
  } else {
    try {
      secretBytes = bs58.decode(trimmed);
    } catch {
      return {
        configured: false,
        keypair: null,
        publicKey: null,
        error:
          "SOLANA_BOT_PRIVATE_KEY bukan string base58 yang valid; gunakan secret key 64-byte base58 atau array JSON 64 angka.",
      };
    }

    if (secretBytes.length !== 64) {
      return {
        configured: false,
        keypair: null,
        publicKey: null,
        error:
          "Panjang SOLANA_BOT_PRIVATE_KEY base58 harus tepat 64 byte (secret key penuh Solana).",
      };
    }
  }

  try {
    const keypair = Keypair.fromSecretKey(secretBytes);
    return {
      configured: true,
      keypair,
      publicKey: keypair.publicKey.toBase58(),
    };
  } catch {
    return {
      configured: false,
      keypair: null,
      publicKey: null,
      error:
        "SOLANA_BOT_PRIVATE_KEY gagal divalidasi sebagai keypair Solana yang sah.",
    };
  }
}

/**
 * Deserializes a Jupiter Swap v1 base64 `VersionedTransaction`, signs it with
 * `keypair`, and returns the signed base64 payload alongside the pre-broadcast
 * base58 transaction signature so callers can persist `pendingTxSig` first.
 */
export function signJupiterVersionedTransaction(
  base64Tx: string,
  keypair: Keypair
): SignedTransactionResult {
  if (typeof base64Tx !== "string" || base64Tx.trim().length === 0) {
    throw new Error("Payload transaksi Jupiter base64 kosong.");
  }

  let tx: VersionedTransaction;
  try {
    const rawBytes = Buffer.from(base64Tx.trim(), "base64");
    if (rawBytes.length === 0) {
      throw new Error("empty");
    }
    tx = VersionedTransaction.deserialize(rawBytes);
  } catch {
    throw new Error(
      "Gagal mendeserialisasi VersionedTransaction base64 dari Jupiter."
    );
  }

  try {
    tx.sign([keypair]);
  } catch {
    throw new Error(
      `Gagal menandatangani transaksi Jupiter dengan burner wallet (${keypair.publicKey.toBase58()}).`
    );
  }

  const primarySig = tx.signatures[0];
  if (
    !primarySig ||
    primarySig.length !== 64 ||
    !primarySig.some((byte) => byte !== 0)
  ) {
    throw new Error(
      "Transaksi Jupiter tidak memiliki signature fee-payer yang valid setelah penandatanganan."
    );
  }

  const signature = bs58.encode(primarySig);
  const signedBase64 = Buffer.from(tx.serialize()).toString("base64");
  return { signedBase64, signature };
}

/**
 * Parses a confirmed Solana `getTransaction` result to extract exact fee- and
 * rent-inclusive net wallet SOL delta, transaction fee in SOL, and exact BigInt
 * token balance delta & post balance for `(owner === walletPubkey && mint)`.
 */
export function parseConfirmedSwapBalances(
  txResult: ConfirmedSwapTxResult,
  walletPubkey: string,
  mint: string
): ParsedSwapBalances {
  if (!txResult || !txResult.meta) {
    throw new Error("Data meta transaksi Solana tidak tersedia.");
  }

  const { meta, transaction } = txResult;
  if (meta.err != null) {
    let errDetail = "transaksi gagal dieksekusi on-chain";
    try {
      errDetail = JSON.stringify(meta.err);
    } catch {
      // keep fallback detail
    }
    throw new Error(`Transaksi swap gagal on-chain (meta.err: ${errDetail}).`);
  }

  if (typeof walletPubkey !== "string" || walletPubkey.trim().length === 0) {
    throw new Error("walletPubkey tidak boleh kosong.");
  }
  const normalizedWallet = walletPubkey.trim();

  const preBalances = meta.preBalances;
  const postBalances = meta.postBalances;
  if (
    !Array.isArray(preBalances) ||
    !Array.isArray(postBalances) ||
    preBalances.length === 0 ||
    preBalances.length !== postBalances.length
  ) {
    throw new Error(
      "Data meta.preBalances / meta.postBalances transaksi tidak lengkap."
    );
  }

  const accountKeys: string[] = [];
  const rawKeys =
    transaction?.message?.accountKeys ??
    transaction?.message?.staticAccountKeys ??
    [];
  for (const entry of rawKeys) {
    accountKeys.push(extractAccountKeyString(entry) ?? "");
  }

  if (meta.loadedAddresses && accountKeys.length < preBalances.length) {
    for (const entry of meta.loadedAddresses.writable ?? []) {
      accountKeys.push(extractAccountKeyString(entry) ?? "");
    }
    for (const entry of meta.loadedAddresses.readonly ?? []) {
      accountKeys.push(extractAccountKeyString(entry) ?? "");
    }
  }

  const walletIndex = accountKeys.indexOf(normalizedWallet);
  if (walletIndex < 0 || walletIndex >= preBalances.length) {
    throw new Error(
      `Wallet ${normalizedWallet} tidak ditemukan pada accountKeys transaksi.`
    );
  }

  const preLamports = preBalances[walletIndex];
  const postLamports = postBalances[walletIndex];
  if (
    typeof preLamports !== "number" ||
    !Number.isSafeInteger(preLamports) ||
    preLamports < 0 ||
    typeof postLamports !== "number" ||
    !Number.isSafeInteger(postLamports) ||
    postLamports < 0
  ) {
    throw new Error("Nilai lamports preBalances/postBalances tidak valid.");
  }

  const deltaLamports = BigInt(postLamports) - BigInt(preLamports);
  const netSolDeltaSol = Number(deltaLamports) / LAMPORTS_PER_SOL;

  const feeLamports =
    typeof meta.fee === "number" && Number.isFinite(meta.fee) && meta.fee >= 0
      ? meta.fee
      : 0;
  const feeSol = feeLamports / LAMPORTS_PER_SOL;

  let preTokenTotal = 0n;
  for (const entry of meta.preTokenBalances ?? []) {
    if (entry.owner === normalizedWallet && entry.mint === mint) {
      const amount = parseNonNegativeBigInt(entry.uiTokenAmount?.amount ?? "0");
      if (amount === null) {
        throw new Error(
          `Saldo preTokenBalances tidak valid untuk mint ${mint}.`
        );
      }
      preTokenTotal += amount;
    }
  }

  let postTokenTotal = 0n;
  for (const entry of meta.postTokenBalances ?? []) {
    if (entry.owner === normalizedWallet && entry.mint === mint) {
      const amount = parseNonNegativeBigInt(entry.uiTokenAmount?.amount ?? "0");
      if (amount === null) {
        throw new Error(
          `Saldo postTokenBalances tidak valid untuk mint ${mint}.`
        );
      }
      postTokenTotal += amount;
    }
  }

  const tokenDelta = postTokenTotal - preTokenTotal;

  return {
    netSolDeltaSol,
    feeSol,
    tokenDeltaRaw: tokenDelta.toString(),
    postTokenAmountRaw: postTokenTotal.toString(),
  };
}

/**
 * Determines whether a token account (SPL Token or Token-2022) can be safely
 * closed to reclaim ATA rent via a plain `CloseAccount` instruction.
 * Fail-closed on WSOL (`SOL_MINT`), non-zero balances, unknown programs,
 * malformed amounts, non-closable Token-2022 extensions, or unverified/non-zero
 * withheld transfer fees.
 */
export function canSafelyCloseAta(account: AtaSafetyCheckInput): boolean {
  if (!account || typeof account.mint !== "string") {
    return false;
  }
  const trimmedMint = account.mint.trim();
  if (!trimmedMint) {
    return false;
  }
  if (!SUPPORTED_TOKEN_PROGRAMS.has(account.tokenProgramId)) {
    return false;
  }
  if (trimmedMint === SOL_MINT) {
    return false;
  }

  const amount = parseNonNegativeBigInt(account.amountRaw);
  if (amount === null || amount !== 0n) {
    return false;
  }

  if (account.extensions) {
    for (const entry of account.extensions) {
      if (typeof entry === "string") {
        const extName = entry.trim();
        if (!extName) return false;
        if (NON_CLOSABLE_EXTENSIONS.has(extName)) {
          return false;
        }
        // Without state proving withheldAmount === 0, fail closed on transferFeeAmount
        if (
          extName === "transferFeeAmount" ||
          extName === "transferFeeConfig"
        ) {
          return false;
        }
      } else if (entry && typeof entry === "object") {
        const extName =
          typeof entry.extension === "string" ? entry.extension.trim() : "";
        if (!extName) return false;
        if (NON_CLOSABLE_EXTENSIONS.has(extName)) {
          return false;
        }
        if (
          extName === "transferFeeAmount" ||
          extName === "transferFeeConfig"
        ) {
          const withheld = parseNonNegativeBigInt(entry.state?.withheldAmount);
          if (withheld === null || withheld !== 0n) {
            return false;
          }
        }
      } else {
        return false;
      }
    }
  }

  return true;
}

/**
 * Encodes an SPL Token or Token-2022 `CloseAccount` instruction (opcode `9`)
 * with exact 3 account metas:
 *   0: `ata` (writable)
 *   1: `owner` destination (writable)
 *   2: `owner` authority (signer)
 */
export function buildCloseAtaInstruction(params: {
  ataAddress: string;
  ownerPubkey: string;
  tokenProgramId: string;
}): TransactionInstruction {
  if (!SUPPORTED_TOKEN_PROGRAMS.has(params.tokenProgramId)) {
    throw new Error(
      "tokenProgramId harus berupa SPL Token atau Token-2022 program ID yang valid."
    );
  }

  const ataPubkey = parsePublicKeyStrict(params.ataAddress, "ataAddress");
  const ownerPubkey = parsePublicKeyStrict(params.ownerPubkey, "ownerPubkey");
  const programPubkey = new PublicKey(params.tokenProgramId);

  if (ataPubkey.equals(ownerPubkey)) {
    throw new Error("ataAddress tidak boleh sama dengan ownerPubkey.");
  }

  return new TransactionInstruction({
    programId: programPubkey,
    keys: [
      { pubkey: ataPubkey, isSigner: false, isWritable: true },
      { pubkey: ownerPubkey, isSigner: false, isWritable: true },
      { pubkey: ownerPubkey, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([SPL_CLOSE_ACCOUNT_OPCODE]),
  });
}

/**
 * Builds and signs a lightweight single-instruction `CloseAccount` transaction
 * ready for Helius `sendTransaction` (`encoding: "base64"`).
 */
export function buildSignedCloseAtaTransaction(params: {
  ataAddress: string;
  ownerKeypair: Keypair;
  tokenProgramId: string;
  recentBlockhash: string;
}): SignedTransactionResult {
  if (
    typeof params.recentBlockhash !== "string" ||
    params.recentBlockhash.trim().length === 0
  ) {
    throw new Error("recentBlockhash tidak boleh kosong.");
  }

  const closeIx = buildCloseAtaInstruction({
    ataAddress: params.ataAddress,
    ownerPubkey: params.ownerKeypair.publicKey.toBase58(),
    tokenProgramId: params.tokenProgramId,
  });

  const tx = new Transaction({
    feePayer: params.ownerKeypair.publicKey,
    recentBlockhash: params.recentBlockhash.trim(),
  });
  tx.add(closeIx);

  try {
    tx.sign(params.ownerKeypair);
  } catch {
    throw new Error("Gagal menandatangani transaksi CloseAccount ATA.");
  }

  if (!tx.signature || tx.signature.length !== 64) {
    throw new Error(
      "Transaksi CloseAccount ATA tidak menghasilkan signature yang valid."
    );
  }

  const signature = bs58.encode(tx.signature);
  const signedBase64 = tx.serialize().toString("base64");
  return { signedBase64, signature };
}

async function fetchOwnerTokenAccountsForProgram(params: {
  rpcUrl: string;
  walletPubkey: string;
  tokenProgramId: string;
  fetchImpl: typeof fetch;
}): Promise<ParsedRpcTokenAccount[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_RPC_TIMEOUT_MS);
  const safeRpcLabel = redactRpcUrl(params.rpcUrl);

  try {
    const res = await params.fetchImpl(params.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTokenAccountsByOwner",
        params: [
          params.walletPubkey,
          { programId: params.tokenProgramId },
          // Default 'finalized' lags ~13 s: a just-bought ATA would read as 0 and be written off.
          { encoding: "jsonParsed", commitment: "confirmed" },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(
        `RPC getTokenAccountsByOwner (${safeRpcLabel}) gagal dengan HTTP ${res.status}.`
      );
    }

    const payload = (await res.json()) as {
      error?: { code?: number; message?: string };
      result?: {
        value?: Array<{
          pubkey?: string;
          account?: {
            owner?: string;
            data?: {
              parsed?: {
                info?: {
                  mint?: string;
                  owner?: string;
                  tokenAmount?: { amount?: string };
                  extensions?: AtaExtensionEntry[];
                };
              };
            };
          };
        }>;
      } | null;
    } | null;

    if (!payload || typeof payload !== "object") {
      throw new Error(
        `RPC getTokenAccountsByOwner (${safeRpcLabel}) mengembalikan payload tidak valid.`
      );
    }

    if (payload.error) {
      const codePart =
        payload.error.code !== undefined ? ` (${payload.error.code})` : "";
      throw new Error(
        `RPC getTokenAccountsByOwner (${safeRpcLabel}) mengembalikan error${codePart}.`
      );
    }

    const items = payload.result?.value;
    if (!Array.isArray(items)) {
      throw new Error(
        `RPC getTokenAccountsByOwner (${safeRpcLabel}) mengembalikan format tidak valid (result.value bukan array).`
      );
    }

    const parsedAccounts: ParsedRpcTokenAccount[] = [];
    for (const item of items) {
      const ataAddress = item?.pubkey;
      const info = item?.account?.data?.parsed?.info;
      const mint = info?.mint;
      const amountRaw = info?.tokenAmount?.amount;
      const owner = info?.owner ?? params.walletPubkey;
      const programId = item?.account?.owner ?? params.tokenProgramId;

      if (
        typeof ataAddress !== "string" ||
        ataAddress.trim().length === 0 ||
        typeof mint !== "string" ||
        mint.trim().length === 0 ||
        typeof amountRaw !== "string" ||
        !UNSIGNED_INTEGER_RE.test(amountRaw.trim())
      ) {
        throw new Error(
          `RPC getTokenAccountsByOwner (${safeRpcLabel}) mengembalikan entri token account tidak valid tanpa parsed.info yang lengkap.`
        );
      }

      if (owner !== params.walletPubkey) {
        continue;
      }

      parsedAccounts.push({
        ataAddress: ataAddress.trim(),
        mint: mint.trim(),
        owner,
        amountRaw: amountRaw.trim(),
        tokenProgramId: programId,
        extensions: Array.isArray(info?.extensions) ? info.extensions : [],
      });
    }

    return parsedAccounts;
  } catch (err) {
    if (
      controller.signal.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      throw new Error(
        `RPC getTokenAccountsByOwner (${safeRpcLabel}) timeout.`
      );
    }
    if (
      err instanceof Error &&
      err.message.startsWith("RPC getTokenAccountsByOwner")
    ) {
      throw err;
    }
    throw new Error(
      `Gagal mengambil daftar token account wallet dari RPC (${safeRpcLabel}).`
    );
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllWalletTokenAccounts(params: {
  rpcUrl: string;
  walletPubkey: string;
  fetchImpl?: typeof fetch;
}): Promise<ParsedRpcTokenAccount[]> {
  if (typeof params.rpcUrl !== "string" || params.rpcUrl.trim().length === 0) {
    throw new Error("Helius RPC URL belum dikonfigurasi.");
  }
  const normalizedWallet = parsePublicKeyStrict(
    params.walletPubkey,
    "walletPubkey"
  ).toBase58();
  const fetchImpl = params.fetchImpl ?? fetch;

  const [splAccounts, token2022Accounts] = await Promise.all([
    fetchOwnerTokenAccountsForProgram({
      rpcUrl: params.rpcUrl.trim(),
      walletPubkey: normalizedWallet,
      tokenProgramId: SPL_TOKEN_PROGRAM_ID,
      fetchImpl,
    }),
    fetchOwnerTokenAccountsForProgram({
      rpcUrl: params.rpcUrl.trim(),
      walletPubkey: normalizedWallet,
      tokenProgramId: TOKEN_2022_PROGRAM_ID,
      fetchImpl,
    }),
  ]);

  return [...splAccounts, ...token2022Accounts];
}

/**
 * Queries both SPL Token and Token-2022 programs via `getTokenAccountsByOwner`
 * (`jsonParsed`) and returns every zero-balance ATA that passes `canSafelyCloseAta`.
 */
export async function fetchWalletEmptyClosableAtas(params: {
  rpcUrl: string;
  walletPubkey: string;
  fetchImpl?: typeof fetch;
}): Promise<EmptyClosableAta[]> {
  const allAccounts = await fetchAllWalletTokenAccounts(params);
  const seenAtas = new Set<string>();
  const closable: EmptyClosableAta[] = [];

  for (const acc of allAccounts) {
    if (seenAtas.has(acc.ataAddress)) continue;
    if (
      canSafelyCloseAta({
        mint: acc.mint,
        amountRaw: acc.amountRaw,
        tokenProgramId: acc.tokenProgramId,
        extensions: acc.extensions,
      })
    ) {
      seenAtas.add(acc.ataAddress);
      closable.push({
        ataAddress: acc.ataAddress,
        mint: acc.mint,
        tokenProgramId: acc.tokenProgramId,
      });
    }
  }

  return closable;
}

/**
 * Reconciles live positions against on-chain Solana state on startup or prior
 * to submitting a live exit swap:
 * 1. If `status === "EXITING"` and `pendingTxSig` exists -> `RESUME_PENDING_TX`
 *    (caller must check `getSignatureStatuses` before retrying or closing).
 * 2. Otherwise queries real SPL + Token-2022 ATA balances via Helius
 *    `getTokenAccountsByOwner` and flags `MARK_EXTERNALLY_CLOSED` (`0n`),
 *    `UPDATE_BALANCE` (on-chain balance reduced below SQLite), or `UNCHANGED`.
 */
export async function reconcileLivePositionsOnChain(params: {
  positions: DexPosition[];
  rpcUrl: string;
  walletPubkey: string;
  fetchImpl?: typeof fetch;
}): Promise<LivePositionReconciliationResult[]> {
  const livePositions = params.positions.filter((pos) => pos.mode === "live");
  if (livePositions.length === 0) {
    return [];
  }

  const isPendingExit = (pos: DexPosition): boolean =>
    pos.status === "EXITING" &&
    typeof pos.pendingTxSig === "string" &&
    pos.pendingTxSig.trim().length > 0;

  const needsBalanceLookup = livePositions.some((pos) => !isPendingExit(pos));

  const accountsByMint = new Map<string, ParsedRpcTokenAccount[]>();
  if (needsBalanceLookup) {
    const onChainAccounts = await fetchAllWalletTokenAccounts({
      rpcUrl: params.rpcUrl,
      walletPubkey: params.walletPubkey,
      fetchImpl: params.fetchImpl,
    });

    for (const acc of onChainAccounts) {
      const existing = accountsByMint.get(acc.mint);
      if (existing) {
        existing.push(acc);
      } else {
        accountsByMint.set(acc.mint, [acc]);
      }
    }
  }

  const results: LivePositionReconciliationResult[] = [];

  for (const pos of livePositions) {
    if (isPendingExit(pos)) {
      const sigPrefix = pos.pendingTxSig!.trim().slice(0, 12);
      results.push({
        positionId: pos.id,
        action: "RESUME_PENDING_TX",
        ...(pos.ataAddress ? { ataAddress: pos.ataAddress } : {}),
        ...(pos.tokenProgramId ? { tokenProgramId: pos.tokenProgramId } : {}),
        note: `Posisi ${pos.symbol} memiliki pendingTxSig (${sigPrefix}...) pada status EXITING; verifikasi status transaksi on-chain terlebih dahulu.`,
      });
      continue;
    }

    const matchingAccounts = accountsByMint.get(pos.mint) ?? [];
    let onChainTotal = 0n;
    for (const acc of matchingAccounts) {
      onChainTotal += BigInt(acc.amountRaw);
    }

    const matchedByKnownAta = pos.ataAddress
      ? matchingAccounts.find((acc) => acc.ataAddress === pos.ataAddress)
      : undefined;
    const primaryNonZero = matchingAccounts.find(
      (acc) => BigInt(acc.amountRaw) > 0n
    );
    const chosenAccount =
      matchedByKnownAta ?? primaryNonZero ?? matchingAccounts[0];

    const resolvedAta =
      chosenAccount?.ataAddress ?? pos.ataAddress ?? undefined;
    const resolvedProgramId =
      chosenAccount?.tokenProgramId ??
      (pos.tokenProgramId ? pos.tokenProgramId : undefined);

    const expectedAmount =
      parseNonNegativeBigInt(pos.remainingTokenAmount) ?? 0n;

    if (onChainTotal === 0n) {
      results.push({
        positionId: pos.id,
        action: "MARK_EXTERNALLY_CLOSED",
        onChainAmountRaw: "0",
        ...(resolvedAta ? { ataAddress: resolvedAta } : {}),
        ...(resolvedProgramId ? { tokenProgramId: resolvedProgramId } : {}),
        note: `Saldo on-chain ${pos.symbol} adalah 0 (ATA kosong atau sudah ditutup); tandai posisi ditutup secara eksternal.`,
      });
      continue;
    }

    if (onChainTotal < expectedAmount) {
      results.push({
        positionId: pos.id,
        action: "UPDATE_BALANCE",
        onChainAmountRaw: onChainTotal.toString(),
        ...(resolvedAta ? { ataAddress: resolvedAta } : {}),
        ...(resolvedProgramId ? { tokenProgramId: resolvedProgramId } : {}),
        note: `Saldo on-chain ${pos.symbol} (${onChainTotal.toString()}) lebih kecil dari SQLite (${expectedAmount.toString()}); sesuaikan remainingTokenAmount.`,
      });
      continue;
    }

    const surplusNote =
      onChainTotal > expectedAmount
        ? `Saldo on-chain ${pos.symbol} (${onChainTotal.toString()}) melebihi catatan bot (${expectedAmount.toString()}); pertahankan ukuran posisi bot.`
        : `Saldo on-chain ${pos.symbol} sesuai dengan SQLite (${expectedAmount.toString()}).`;

    results.push({
      positionId: pos.id,
      action: "UNCHANGED",
      onChainAmountRaw: onChainTotal.toString(),
      ...(resolvedAta ? { ataAddress: resolvedAta } : {}),
      ...(resolvedProgramId ? { tokenProgramId: resolvedProgramId } : {}),
      note: surplusNote,
    });
  }

  return results;
}
