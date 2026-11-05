import { createHash } from 'node:crypto'
import BN from 'bn.js'
import bs58 from 'bs58'
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Transaction, VersionedTransaction } from '@solana/web3.js'
import { NATIVE_MINT, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token'
import { DynamicBondingCurveClient, DYNAMIC_BONDING_CURVE_PROGRAM_ID, deriveDbcPoolAddress,
  deriveDbcPoolAuthority, deriveDbcTokenVaultAddress, deriveMintMetadata } from '@meteora-ag/dynamic-bonding-curve-sdk'
import { isApprovedLaunchFee, readFeeSchedule } from './launch-fee.mjs'
import { launchBuyMinFee, launchBuyQuote } from './launch-buy.mjs'
import { validTicker } from './launch-symbols.mjs'
import { assertWalletAllowed } from './blocked-wallets.mjs'

export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
export const BUNDLE_COMPUTE_UNITS = 400_000
export const BUNDLE_MICRO_LAMPORTS = 1000
const PRIORITY_FEE = 400n, MAX_U64 = (1n << 64n) - 1n
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = (code, message) => Object.assign(new Error(message), { code })
const decimal = (value, positive = false) => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > MAX_U64 || (positive && BigInt(value) === 0n)) {
    throw Error('Bundle amounts must be canonical integer lamports within u64')
  }
  return BigInt(value)
}
const integer = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Solana returned an unavailable integer amount')
  return BigInt(value)
}
const signer = value => {
  const key = new PublicKey(value)
  if (key.toBase58() !== value || !PublicKey.isOnCurve(key.toBytes())) throw Error('Bundle owner must be a signing public key')
  assertWalletAllowed(value)
  return key
}
export const unsignedBundleTransaction = tx => tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64')

export function validateBundleRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      !/^[1-9]\d{0,17}$/.test(request.repoId ?? '') || typeof request.repositoryUrl !== 'string' ||
      !/^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/?$/.test(request.repositoryUrl) ||
      typeof request.tokenName !== 'string' || !request.tokenName.trim() || Buffer.byteLength(request.tokenName) > 32 ||
      !validTicker(request.tokenSymbol) || request.tokenSymbol.length > 10 || typeof request.tokenImage !== 'string' ||
      !Array.isArray(request.buys) || request.buys.length > 4) throw Error('Unsupported repo.ing bundle request')
  signer(request.launcherWallet); decimal(request.initialBuyLamports, true)
  const owners = new Set([request.launcherWallet])
  for (const buy of request.buys) {
    signer(buy.wallet); decimal(buy.inputLamports, true)
    if (owners.has(buy.wallet) || !Number.isInteger(buy.slippageBps) || buy.slippageBps < 0 || buy.slippageBps > 1000) {
      throw Error('Choose distinct wallets and slippage from 0 to 1000 bps')
    }
    owners.add(buy.wallet)
  }
  const tip = decimal(request.tipLamports, true)
  if (tip < 1000n || tip > 10_000_000n) throw Error('Bundle tip must be between 1000 and 10000000 lamports')
  return request
}

export function assertBundleConfig(fixed) {
  if (!fixed || !fixed.quoteMint.equals(NATIVE_MINT) || fixed.tokenType !== 0 || fixed.tokenDecimal !== 6 ||
      fixed.collectFeeMode !== 0 || fixed.migrationOption !== 1 || !isApprovedLaunchFee(fixed) ||
      fixed.poolFees.dynamicFee.initialized !== 0 || fixed.poolCreationFee.toString() !== '0' ||
      fixed.creatorTradingFeePercentage !== 71 || fixed.creatorPermanentLockedLiquidityPercentage !== 50 ||
      fixed.partnerPermanentLockedLiquidityPercentage !== 50 || fixed.creatorLiquidityPercentage !== 0 ||
      fixed.partnerLiquidityPercentage !== 0 || fixed.preMigrationTokenSupply.toString() !== '1000000000000000') {
    throw fail('LAUNCH_BUNDLE_CONFIG_UNSUPPORTED', 'Unsupported repo.ing Standard launch configuration')
  }
}

// Quotes share a virtual pool. Later buyers do not receive the creation transaction's minimum-fee exception.
export function quoteLaunchBundle(client, fixed, request) {
  assertBundleConfig(fixed)
  let first
  try { first = launchBuyQuote(client, fixed, request.initialBuyLamports) }
  catch (error) {
    if (/exceeds 3%/.test(error.message)) throw fail('LAUNCH_BUNDLE_FIRST_BUY_CAP', error.message)
    throw error
  }
  const poolState = { sqrtPrice: fixed.sqrtStartPrice.clone(), quoteReserve: new BN(0), baseReserve: new BN(0),
    activationPoint: new BN(0), volatilityTracker: { lastUpdateTimestamp: new BN(0), sqrtPriceReference: new BN(0),
      volatilityAccumulator: new BN(0), volatilityReference: new BN(0), padding: [] } }
  const buys = [{ wallet: request.launcherWallet, inputLamports: request.initialBuyLamports, slippageBps: 0 }, ...request.buys]
  return buys.map((buy, index) => {
    const quote = client.pool.swapQuote({ virtualPool: { poolState }, config: fixed, swapBaseForQuote: false,
      amountIn: new BN(buy.inputLamports), slippageBps: buy.slippageBps, hasReferral: false,
      currentPoint: new BN(0), eligibleForFirstSwapWithMinFee: index === 0 && launchBuyMinFee(fixed) })
    if (index === 0 && !quote.outputAmount.eq(first.outputAmount)) throw Error('First-buy quote does not match the launch profile')
    poolState.sqrtPrice = quote.nextSqrtPrice
    poolState.quoteReserve = poolState.quoteReserve.add(quote.actualInputAmount)
    if (poolState.quoteReserve.gte(fixed.migrationQuoteThreshold) || quote.outputAmount.lten(0) || quote.minimumAmountOut.lten(0)) {
      throw fail('LAUNCH_BUNDLE_CURVE_LIMIT', 'Bundle would exhaust or graduate the curve; reduce the buys')
    }
    return { ...buy, expectedOutput: quote.outputAmount.toString(), minimumOutput: quote.minimumAmountOut.toString(),
      tradeFeeLamports: quote.tradingFee.add(quote.protocolFee).add(quote.referralFee).toString() }
  })
}

// Future pool swaps cannot use SDK pool.swap(), which fetches a pool that does not exist yet.
// This calls the SDK's public program interface with deterministic ordinary-SPL accounts.
export async function buildFuturePoolBuy(client, { config, mint, pool, owner, inputLamports, minimumOutput, instructionsSysvar }) {
  const input = getAssociatedTokenAddressSync(NATIVE_MINT, owner)
  const output = getAssociatedTokenAddressSync(mint, owner)
  const swap = await client.state.getProgram().methods.swap({ amountIn: new BN(inputLamports), minimumAmountOut: new BN(minimumOutput) })
    .accountsPartial({ baseMint: mint, quoteMint: NATIVE_MINT, pool, config,
      baseVault: deriveDbcTokenVaultAddress(pool, mint), quoteVault: deriveDbcTokenVaultAddress(pool, NATIVE_MINT),
      poolAuthority: deriveDbcPoolAuthority(), referralTokenAccount: null, inputTokenAccount: input, outputTokenAccount: output,
      payer: owner, tokenBaseProgram: TOKEN_PROGRAM_ID, tokenQuoteProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(instructionsSysvar ? [{ pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false }] : []).instruction()
  return new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(owner, input, owner, NATIVE_MINT),
    createAssociatedTokenAccountIdempotentInstruction(owner, output, owner, mint),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: input, lamports: BigInt(inputLamports) }),
    createSyncNativeInstruction(input), swap, createCloseAccountInstruction(input, owner, owner))
}

export function createLaunchBundleBuilder({ connection, config, creator, metadataOrigin, tipRecipient,
  expectedGenesis = MAINNET_GENESIS, now = () => new Date(), makeMint = () => Keypair.generate() }) {
  const client = new DynamicBondingCurveClient(connection, 'confirmed'), configKey = new PublicKey(config)
  const origin = new URL(metadataOrigin)
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw Error('Bundle metadata origin must be an HTTPS origin')
  }
  const tipKey = new PublicKey(tipRecipient)
  return { creatorWallet: creator.publicKey.toBase58(), async prepare({ request, repository, attemptId }) {
    validateBundleRequest(request)
    if (String(repository.githubRepoId ?? repository.id) !== request.repoId || !/^[0-9a-f-]{36}$/i.test(attemptId)) throw Error('Bundle repository or attempt identity mismatch')
    const genesisHash = await connection.getGenesisHash()
    if (genesisHash !== expectedGenesis) throw fail('LAUNCH_BUNDLE_WRONG_NETWORK', 'Wrong Solana network for repo.ing bundles')
    const [configInfo, tipInfo] = await Promise.all([connection.getAccountInfo(configKey, 'confirmed'), connection.getAccountInfo(tipKey, 'confirmed')])
    if (!configInfo || configInfo.executable || !configInfo.owner.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID)) throw fail('LAUNCH_BUNDLE_CONFIG_UNAVAILABLE', 'DBC config is unavailable')
    if (!tipInfo || tipInfo.executable || !tipInfo.owner.equals(SystemProgram.programId) || tipInfo.data.length !== 0 ||
        integer(tipInfo.lamports) < integer(await connection.getMinimumBalanceForRentExemption(0, 'confirmed'))) throw fail('LAUNCH_BUNDLE_TIP_UNAVAILABLE', 'Bundle tip account is unavailable')
    const fixed = client.state.getProgram().coder.accounts.decode('poolConfig', configInfo.data)
    const quotes = quoteLaunchBundle(client, fixed, request), mintKey = makeMint(), mint = mintKey.publicKey
    const pool = deriveDbcPoolAddress(NATIVE_MINT, mint, configKey)
    const owners = quotes.map(buy => signer(buy.wallet))
    if (owners.some(key => key.equals(creator.publicKey) || key.equals(mint) || key.equals(tipKey))) throw Error('Bundle authorities must be distinct')
    const created = [mint, pool, deriveDbcTokenVaultAddress(pool, mint), deriveDbcTokenVaultAddress(pool, NATIVE_MINT), deriveMintMetadata(mint),
      ...owners.flatMap(owner => [getAssociatedTokenAddressSync(NATIVE_MINT, owner), getAssociatedTokenAddressSync(mint, owner)])]
    const absent = await connection.getMultipleAccountsInfo(created, 'confirmed')
    if (absent.length !== created.length || absent.some(account => account !== null)) throw fail('LAUNCH_BUNDLE_ACCOUNT_EXISTS', 'Bundle requires absent launch accounts and empty wrapped SOL accounts')
    const uri = `${origin.origin}/api/token-metadata/${mint.toBase58()}`
    const first = await client.creator.createPoolWithFirstBuy({ createPoolParam: { baseMint: mint, config: configKey,
      name: request.tokenName, symbol: request.tokenSymbol, uri, payer: owners[0], poolCreator: creator.publicKey },
      firstBuyParam: { buyer: owners[0], buyAmount: new BN(quotes[0].inputLamports), minimumAmountOut: new BN(quotes[0].minimumOutput), referralTokenAccount: null } })
    const transactions = [first]
    for (let index = 1; index < quotes.length; index++) transactions.push(await buildFuturePoolBuy(client, {
      config: configKey, mint, pool, owner: owners[index], ...quotes[index], instructionsSysvar: launchBuyMinFee(fixed) }))
    transactions.at(-1).add(SystemProgram.transfer({ fromPubkey: owners.at(-1), toPubkey: tipKey, lamports: BigInt(request.tipLamports) }))
    const latest = await connection.getLatestBlockhash('confirmed')
    for (let index = 0; index < transactions.length; index++) {
      transactions[index] = new Transaction({ feePayer: owners[index], recentBlockhash: latest.blockhash }).add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: BUNDLE_COMPUTE_UNITS }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: BUNDLE_MICRO_LAMPORTS }), ...transactions[index].instructions)
      if (Buffer.from(unsignedBundleTransaction(transactions[index]), 'base64').length > 1232) throw fail('LAUNCH_BUNDLE_PACKET_TOO_LARGE', 'Bundle packet exceeds the Solana size limit')
    }
    const rents = new Map(await Promise.all([82, 165, 424, 607, 1308].map(async size => [size, integer(await connection.getMinimumBalanceForRentExemption(size, 'confirmed'))])))
    const accountInfos = await connection.getMultipleAccountsInfo(owners, 'confirmed')
    if (accountInfos.length !== owners.length) throw fail('LAUNCH_BUNDLE_BALANCE_UNAVAILABLE', 'Bundle owner balances unavailable')
    const packets = []
    for (let index = 0; index < transactions.length; index++) {
      const tx = transactions[index], quote = quotes[index], account = accountInfos[index]
      if (!account || account.executable || !account.owner.equals(SystemProgram.programId) || account.data.length !== 0) throw fail('LAUNCH_BUNDLE_WALLET_UNAVAILABLE', 'Bundle owner is not a funded ordinary SOL wallet')
      const fee = integer((await connection.getFeeForMessage(tx.compileMessage(), 'confirmed')).value)
      if (fee !== BigInt(index === 0 ? 3 : 1) * 5000n + PRIORITY_FEE) throw fail('LAUNCH_BUNDLE_COSTS_UNAVAILABLE', 'Unsupported signature or priority fee')
      const rent = index === 0 ? rents.get(82) + rents.get(424) + 4n * rents.get(165) + rents.get(607) + rents.get(1308) + 5440n : 2n * rents.get(165)
      const maxDebit = BigInt(quote.inputLamports) + fee + rent + (index === transactions.length - 1 ? BigInt(request.tipLamports) : 0n)
      if (maxDebit > MAX_U64 || integer(account.lamports) < maxDebit) throw fail('LAUNCH_BUNDLE_INSUFFICIENT_FUNDS', 'A selected wallet needs more SOL for its buy, fees, rent and tip')
      packets.push({ index, kind: index === 0 ? 'createAndBuy' : 'buy', owner: quote.wallet,
        providerSigners: index === 0 ? [creator.publicKey.toBase58(), mint.toBase58()] : [], messageSha256: hash(tx.serializeMessage()),
        inputLamports: quote.inputLamports, expectedOutput: quote.expectedOutput, minimumOutput: quote.minimumOutput,
        tradeFeeLamports: quote.tradeFeeLamports, networkFeeLamports: fee.toString(), priorityFeeLamports: PRIORITY_FEE.toString(),
        rentDebitLamports: rent.toString(), maxDebitLamports: maxDebit.toString() })
    }
    // Packet zero can be simulated before the pool exists. Later packets require native same-bank bundle simulation.
    const simulation = await connection.simulateTransaction(VersionedTransaction.deserialize(Buffer.from(unsignedBundleTransaction(transactions[0]), 'base64')),
      { commitment: 'confirmed', sigVerify: false, accounts: { encoding: 'base64', addresses: [owners[0].toBase58()] } })
    const after = simulation.value.accounts?.[0]
    if (simulation.value.err || !Number.isSafeInteger(simulation.value.unitsConsumed) || simulation.value.unitsConsumed > BUNDLE_COMPUTE_UNITS || !after ||
        integer(accountInfos[0].lamports) - integer(after.lamports) > BigInt(packets[0].maxDebitLamports)) throw fail('LAUNCH_BUNDLE_SIMULATION_FAILED', 'Launch packet simulation or cost check failed')
    const schedule = readFeeSchedule(fixed)
    const manifest = { protocolVersion: 1, attemptId,
      repository: { id: request.repoId, fullName: repository.fullName, url: `https://github.com/${repository.fullName}` },
      metadata: { name: request.tokenName, symbol: request.tokenSymbol, uri, imageSha256: hash(Buffer.from(request.tokenImage.split(',')[1] ?? '', 'base64')) },
      deployment: { genesisHash, dbcProgram: DYNAMIC_BONDING_CURVE_PROGRAM_ID.toBase58(), config: configKey.toBase58(), configDataSha256: hash(configInfo.data),
        creator: creator.publicKey.toBase58(), mint: mint.toBase58(), pool: pool.toBase58() },
      blockhash: latest.blockhash, lastValidBlockHeight: integer(latest.lastValidBlockHeight).toString(), expiresAt: new Date(now().getTime() + 120_000).toISOString(),
      feeSchedule: { kind: schedule.kind === 'flat' ? 'flat' : 'exponential', cliffNumerator: schedule.startNumerator.toString(), minimumNumerator: schedule.endNumerator.toString(),
        numberOfPeriods: schedule.numberOfPeriod, periodFrequency: schedule.periodFrequency.toString(), reductionFactor: schedule.reductionFactor.toString(), firstBuyExempt: schedule.firstSwapMinFee },
      tip: { recipient: tipKey.toBase58(), lamports: request.tipLamports }, packets }
    return { manifest, transactions, mintSecretKey: mintKey.secretKey, mint: mint.toBase58(), pool: pool.toBase58(),
      blockhash: latest.blockhash, lastValidBlockHeight: BigInt(latest.lastValidBlockHeight) }
  } }
}

// This deliberately does not allow wallet-appended instructions. Every signature binds the exact reviewed message.
export function validateAndCosign({ manifest, transactions, walletSignedTransactions, creator, mintSecretKey }) {
  const mint = Keypair.fromSecretKey(mintSecretKey)
  if (creator.publicKey.toBase58() !== manifest.deployment.creator || mint.publicKey.toBase58() !== manifest.deployment.mint ||
      !Array.isArray(walletSignedTransactions) || walletSignedTransactions.length !== transactions.length || transactions.length !== manifest.packets.length ||
      transactions.length < 1 || transactions.length > 5) throw Error('Bundle signer set mismatch')
  const signedTransactions = [], signatures = []
  for (let index = 0; index < transactions.length; index++) {
    const reviewed = typeof transactions[index] === 'string' ? Transaction.from(Buffer.from(transactions[index], 'base64')) : transactions[index]
    const encoded = walletSignedTransactions[index]
    if (typeof encoded !== 'string' || encoded.length > 1644 || Buffer.from(encoded, 'base64').toString('base64') !== encoded) throw Error('Invalid signed bundle packet')
    const signed = Transaction.from(Buffer.from(encoded, 'base64')), packet = manifest.packets[index]
    const message = signed.serializeMessage()
    if (!Buffer.from(reviewed.serializeMessage()).equals(message) || hash(message) !== packet.messageSha256 ||
        signed.feePayer.toBase58() !== packet.owner || signed.recentBlockhash !== manifest.blockhash ||
        signed.signatures.length !== (index === 0 ? 3 : 1) || !signed.verifySignatures(false)) throw Error('Bundle message or owner signature changed')
    const expected = new Set([packet.owner, ...(index === 0 ? [manifest.deployment.creator, manifest.deployment.mint] : [])])
    for (const entry of signed.signatures) {
      const key = entry.publicKey.toBase58()
      if (!expected.delete(key) || (key === packet.owner ? !entry.signature : entry.signature !== null)) throw Error('Unexpected or missing bundle signer')
    }
    if (expected.size) throw Error('Incomplete bundle signer set')
    if (index === 0) signed.partialSign(creator, mint)
    if (!signed.verifySignatures()) throw Error('Invalid co-signed bundle')
    signedTransactions.push(signed.serialize().toString('base64')); signatures.push(bs58.encode(signed.signature))
  }
  return { signedTransactions, signatures }
}
