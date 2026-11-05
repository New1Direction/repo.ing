import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import BN from 'bn.js'
import { PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import { NATIVE_MINT } from '@solana/spl-token'
import { DynamicBondingCurveClient, deriveDbcPoolAddress, deriveDbcTokenVaultAddress } from '@meteora-ag/dynamic-bonding-curve-sdk'
import { buildFuturePoolBuy, quoteLaunchBundle, unsignedBundleTransaction, validateAndCosign, validateBundleRequest } from '../src/launch-bundle-builder.mjs'
import { fixtureBuilder, fakeConnection, request, repository, attemptId, owner, buyer, creator, mint, accountFixture, quoteFixture } from './fixtures/launch-bundle-fakes.mjs'
const fixture = JSON.parse(readFileSync(new URL('./fixtures/operator-launch-bundle.json', import.meta.url)))
const prepare = () => fixtureBuilder().prepare({ request, repository, attemptId })
const partial = transactions => transactions.map((tx, i) => { const copy = Transaction.from(Buffer.from(unsignedBundleTransaction(tx), 'base64')); copy.partialSign([owner, buyer][i]); return unsignedBundleTransaction(copy) })

test('fixed public-vector contract builds unchanged packet messages and exact sequential quotes', async () => {
  const built = await prepare()
  assert.deepEqual(built.manifest, fixture.manifest)
  assert.deepEqual(built.transactions.map(unsignedBundleTransaction), fixture.transactions)
  assert.equal(built.manifest.packets[0].tradeFeeLamports, '175000')
  assert.equal(built.manifest.packets[1].tradeFeeLamports, '5044096')
  assert.equal(built.manifest.packets[0].networkFeeLamports, '15400')
  assert.equal(built.manifest.packets[1].networkFeeLamports, '5400')
})

test('later quotes evolve the pool and never inherit the first swap fee exemption', () => {
  const { client, fixed } = quoteFixture()
  const quotes = quoteLaunchBundle(client, fixed, request)
  const reset = client.pool.getQuoteFromInputAmount({ config: fixed, swapBaseForQuote: false, amountIn: new BN(request.buys[0].inputLamports), slippageBps: 100, hasReferral: false, eligibleForFirstSwapWithMinFee: false })
  assert.ok(BigInt(quotes[1].expectedOutput) < BigInt(reset.outputAmount.toString()))
  assert.throws(() => quoteLaunchBundle(client, fixed, { ...request, initialBuyLamports: '5000000000' }), /exceeds 3%/)
  assert.throws(() => quoteLaunchBundle(client, fixed, { ...request, buys: [{ ...request.buys[0], inputLamports: '500000000000' }] }), /Liquidity|graduate|completed/)
})

test('future pool instruction builder matches SDK ordinary-pool swap interface byte for byte', async () => {
  const connection = fakeConnection(), client = new DynamicBondingCurveClient(connection, 'confirmed')
  const fixed = quoteFixture().fixed, config = new PublicKey(accountFixture.address)
  const pool = deriveDbcPoolAddress(NATIVE_MINT, mint.publicKey, config)
  client.pool.getPoolWithConfig = async () => ({ poolConfigState: fixed, virtualPool: { poolState: { baseMint: mint.publicKey, config, poolType: 0,
    baseVault: deriveDbcTokenVaultAddress(pool, mint.publicKey), quoteVault: deriveDbcTokenVaultAddress(pool, NATIVE_MINT) } } })
  const args = { config, mint: mint.publicKey, pool, owner: buyer.publicKey, inputLamports: '10000000', minimumOutput: '179966403583', instructionsSysvar: true }
  const future = await buildFuturePoolBuy(client, args)
  const sdk = await client.pool.swap({ owner: buyer.publicKey, pool, amountIn: new BN(args.inputLamports), minimumAmountOut: new BN(args.minimumOutput), swapBaseForQuote: false, referralTokenAccount: null })
  const ixs = tx => tx.instructions.map(ix => ({ program: ix.programId.toBase58(), data: ix.data.toString('hex'), keys: ix.keys.map(key => ({ ...key, pubkey: key.pubkey.toBase58() })) }))
  assert.deepEqual(ixs(future), ixs(sdk))
})

test('provider adds only its signatures and preserves reviewed owner signatures', async () => {
  const built = await prepare(), walletSignedTransactions = partial(built.transactions)
  const result = validateAndCosign({ ...built, walletSignedTransactions, creator })
  assert.deepEqual(result.signedTransactions, fixture.signedTransactions)
  assert.deepEqual(result.signatures, fixture.signatures)
  for (let i = 0; i < result.signedTransactions.length; i++) {
    const signed = Transaction.from(Buffer.from(result.signedTransactions[i], 'base64'))
    assert.ok(signed.verifySignatures())
    assert.deepEqual(signed.signature, Transaction.from(Buffer.from(walletSignedTransactions[i], 'base64')).signature)
  }
})

test('changed tip, blockhash, packet order, missing signatures and provider pre-signatures are refused', async () => {
  const built = await prepare(), originals = partial(built.transactions)
  const coSign = walletSignedTransactions => validateAndCosign({ ...built, walletSignedTransactions, creator })
  assert.throws(() => coSign([...originals].reverse()), /changed/)
  assert.throws(() => coSign(built.transactions.map(unsignedBundleTransaction)), /signature|signer/)
  assert.throws(() => coSign(fixture.signedTransactions), /Unexpected/)
  for (const mutate of [tx => { tx.recentBlockhash = creator.publicKey.toBase58() }, tx => tx.add(SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: creator.publicKey, lamports: 1 }))]) {
    const tx = Transaction.from(Buffer.from(originals[1], 'base64')); mutate(tx); tx.partialSign(buyer)
    assert.throws(() => coSign([originals[0], unsignedBundleTransaction(tx)]), /changed/)
  }
})

test('duplicate wallets, excess packets, noncanonical integers and excessive tip fail before any reads', () => {
  for (const change of [{ initialBuyLamports: '01' }, { initialBuyLamports: '0' }, { tipLamports: '10000001' },
    { buys: [{ ...request.buys[0], wallet: request.launcherWallet }] }, { buys: Array(5).fill(request.buys[0]) },
    { buys: [{ ...request.buys[0], slippageBps: 1001 }] }, { initialBuyLamports: '18446744073709551616' }]) {
    assert.throws(() => validateBundleRequest({ ...request, ...change }))
  }
})

test('unavailable network, account absence, fees, balances and first packet simulation fail closed', async () => {
  for (const patch of [
    { getGenesisHash: async () => 'wrong' },
    { getMultipleAccountsInfo: async keys => keys.map(() => ({ lamports: 1 })) },
    { getFeeForMessage: async () => ({ value: null }) },
    { simulateTransaction: async () => ({ value: { err: 'failed', unitsConsumed: 1 } }) },
    { simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 400001, accounts: [{ lamports: 1 }] } }) },
  ]) await assert.rejects(() => fixtureBuilder({ ...fakeConnection(), ...patch }).prepare({ request, repository, attemptId }))
})

test('recoverable builder refusals retain stable public error codes', async () => {
  const { client, fixed } = quoteFixture()
  assert.throws(() => quoteLaunchBundle(client, fixed, { ...request, initialBuyLamports: '5000000000' }),
    error => error.code === 'LAUNCH_BUNDLE_FIRST_BUY_CAP')
  const insufficient = fakeConnection(), readAccounts = insufficient.getMultipleAccountsInfo
  insufficient.getMultipleAccountsInfo = async keys => (await readAccounts(keys)).map(account => account ? { ...account, lamports: 1000 } : account)
  await assert.rejects(() => fixtureBuilder(insufficient).prepare({ request, repository, attemptId }),
    error => error.code === 'LAUNCH_BUNDLE_INSUFFICIENT_FUNDS')
  await assert.rejects(() => fixtureBuilder({ ...fakeConnection(), simulateTransaction: async () => ({ value: { err: 'failed' } }) }).prepare({ request, repository, attemptId }),
    error => error.code === 'LAUNCH_BUNDLE_SIMULATION_FAILED')
})
