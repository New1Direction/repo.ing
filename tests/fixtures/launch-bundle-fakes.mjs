import { readFileSync } from 'node:fs'
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js'
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import { DynamicBondingCurveClient } from '@meteora-ag/dynamic-bonding-curve-sdk'
import { MAINNET_GENESIS, createLaunchBundleBuilder } from '../../src/launch-bundle-builder.mjs'
// Public RFC8032 vectors, confined to controlled fixtures. Never funded on mainnet.
export const vectors = ['9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
  'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
  'f5e5767cf153319517630f226876b86c8160cc583bc013744c6bf255f5cc0ee5'].map(seed => Keypair.fromSeed(Buffer.from(seed, 'hex')))
export const [creator, mint, owner, buyer] = vectors
export const accountFixture = JSON.parse(readFileSync(new URL('./launch-fee-config-mainnet.json', import.meta.url)))
export const attemptId = '1fca908a-b7c5-4113-b9bb-8ea1cfe76abd'
export const request = { repositoryUrl: 'https://github.com/fixture/controlled', repoId: '1234567', tokenName: 'Controlled Fixture', tokenSymbol: 'FIXTURE',
  tokenImage: 'data:image/png;base64,AA==', launcherWallet: owner.publicKey.toBase58(), initialBuyLamports: '10000000',
  buys: [{ wallet: buyer.publicKey.toBase58(), inputLamports: '10000000', slippageBps: 100 }], tipLamports: '1000' }
export const repository = { githubRepoId: 1234567n, fullName: 'fixture/controlled' }
export const tipRecipient = '96gYZGLnJYVFmbjzopPSU6QiQWYGNpTEJZgf9ZJGkKtG'
export const configInfo = { data: Buffer.from(accountFixture.data, 'base64'), owner: new PublicKey(accountFixture.owner), executable: false, lamports: accountFixture.lamports }
export function fakeConnection() {
  const funded = { data: Buffer.alloc(0), owner: SystemProgram.programId, executable: false, lamports: 10_000_000_000 }
  const wallets = new Set([owner.publicKey.toBase58(), buyer.publicKey.toBase58()])
  return { getGenesisHash: async () => MAINNET_GENESIS,
    getAccountInfoAndContext: async key => ({ context: { slot: 100 }, value: key.toBase58() === accountFixture.address ? configInfo : null }),
    getAccountInfo: async key => key.toBase58() === accountFixture.address ? configInfo : key.toBase58() === tipRecipient ? funded : key.equals(NATIVE_MINT)
      ? { data: Buffer.alloc(82), owner: TOKEN_PROGRAM_ID, executable: false, lamports: 1461600 } : wallets.has(key.toBase58()) ? funded : null,
    getMultipleAccountsInfo: async keys => keys.map(key => wallets.has(key.toBase58()) ? funded : null),
    getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 500 }),
    getMinimumBalanceForRentExemption: async size => (size + 128) * 6960,
    getFeeForMessage: async message => ({ context: { slot: 100 }, value: message.header.numRequiredSignatures * 5000 + 400 }),
    simulateTransaction: async () => ({ context: { slot: 100 }, value: { err: null, unitsConsumed: 200_000, accounts: [{ ...funded, lamports: 9_980_000_000 }] } }),
  }
}
export function fixtureBuilder(connection = fakeConnection()) {
  return createLaunchBundleBuilder({ connection, config: accountFixture.address, creator, metadataOrigin: 'https://repo.ing', tipRecipient,
    makeMint: () => mint, now: () => new Date('2026-11-05T02:00:00.000Z') })
}
export function quoteFixture() {
  const client = new DynamicBondingCurveClient(new Connection('http://127.0.0.1:8899'), 'confirmed')
  return { client, fixed: client.state.getProgram().coder.accounts.decode('poolConfig', configInfo.data) }
}
