import test from 'node:test'
import assert from 'node:assert/strict'
import { Connection, PublicKey, Transaction } from '@solana/web3.js'
import { getAccount, getAssociatedTokenAddressSync } from '@solana/spl-token'
import { createLaunchBundleBuilder, MAINNET_GENESIS, unsignedBundleTransaction, validateAndCosign } from '../src/launch-bundle-builder.mjs'
import { creator, mint, owner, buyer, request, repository, attemptId, accountFixture, tipRecipient } from './fixtures/launch-bundle-fakes.mjs'
// Explicit isolated validator only. The captured config/program accounts are loaded by the documented proof command.
const enabled = process.env.REPOING_BUNDLE_CHAIN_PROOF === '1'
const endpoint = process.env.SOLANA_RPC_URL ?? ''
if (enabled) assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/, 'Explicit owned loopback validator required')
const connection = enabled ? new Connection(endpoint, 'confirmed') : null
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

const proof = enabled ? test : test.skip
proof('controlled scheduled-fee launch and future-pool buy execute with exact signatures, outputs and debit caps', { timeout: 120000 }, async () => {
  const genesis = await connection.getGenesisHash()
  assert.notEqual(genesis, MAINNET_GENESIS)
  const tipFunding = await connection.requestAirdrop(new PublicKey(tipRecipient), 1_000_000)
  await connection.confirmTransaction({ signature: tipFunding, ...await connection.getLatestBlockhash('confirmed') }, 'confirmed')
  for (const key of [owner, buyer]) {
    const signature = await connection.requestAirdrop(key.publicKey, 2_000_000_000)
    await connection.confirmTransaction({ signature, ...await connection.getLatestBlockhash('confirmed') }, 'confirmed')
  }
  const built = await createLaunchBundleBuilder({ connection, config: accountFixture.address, creator, metadataOrigin: 'https://repo.ing',
    tipRecipient, expectedGenesis: genesis, makeMint: () => mint }).prepare({ request, repository, attemptId })
  const before = await Promise.all([owner, buyer].map(key => connection.getBalance(key.publicKey, 'confirmed')))
  const partials = built.transactions.map((tx, index) => { tx.partialSign([owner, buyer][index]); return unsignedBundleTransaction(tx) })
  const signed = validateAndCosign({ ...built, walletSignedTransactions: partials, creator })
  for (const [index, wire] of signed.signedTransactions.entries()) {
    const raw = Buffer.from(wire, 'base64'), tx = Transaction.from(raw)
    assert.ok(tx.verifySignatures())
    const signature = await connection.sendRawTransaction(raw, { skipPreflight: false })
    assert.equal(signature, signed.signatures[index])
    const result = await connection.confirmTransaction({ signature, blockhash: built.blockhash, lastValidBlockHeight: Number(built.lastValidBlockHeight) }, 'confirmed')
    assert.equal(result.value.err, null)
  }
  for (const [index, key] of [owner, buyer].entries()) {
    const packet = built.manifest.packets[index]
    const account = await getAccount(connection, getAssociatedTokenAddressSync(new PublicKey(built.mint), key.publicKey), 'confirmed')
    assert.ok(account.amount >= BigInt(packet.minimumOutput))
    if (index === 0) assert.equal(account.amount.toString(), packet.expectedOutput)
    // Each later buy was quoted at the maximum scheduled fee; time passing can improve its output.
    const after = await connection.getBalance(key.publicKey, 'confirmed')
    assert.ok(BigInt(before[index] - after) <= BigInt(packet.maxDebitLamports))
    assert.equal(BigInt(before[index] - after), BigInt(packet.maxDebitLamports) - BigInt(await connection.getMinimumBalanceForRentExemption(165)))
    let receipt = null
    for (let poll = 0; poll < 160 && !receipt; poll++) {
      receipt = await connection.getTransaction(signed.signatures[index], { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
      if (!receipt) await pause(250)
    }
    assert.ok(receipt, 'finalized receipt available')
    assert.equal(receipt.meta.err, null)
    assert.equal(receipt.meta.fee.toString(), packet.networkFeeLamports)
    assert.deepEqual(Buffer.from(receipt.transaction.message.serialize()), Transaction.from(Buffer.from(signed.signedTransactions[index], 'base64')).serializeMessage())
  }
})
