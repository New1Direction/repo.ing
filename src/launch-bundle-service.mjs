import { createHash, randomUUID } from 'node:crypto'
import bs58 from 'bs58'
import { validateReviewedTokenImage } from './token-image.mjs'
import { PublicKey, Transaction } from '@solana/web3.js'
import { createLaunchCoordinator } from './launch-coordinator.mjs'
import { createLaunchSessionStore } from './launch-sessions.mjs'
import { resolvePublicRepository } from './github.mjs'
import { assertGithubRepoId } from './market-identity.mjs'
import { assertLaunchAllowed } from './maintainer-opt-outs.mjs'
import { persistLaunchRepository } from './repository-store.mjs'
import { checkLaunchLineage } from './repo-lineage.mjs'
import { assertScheduleAllows } from './launch-schedules.mjs'
import { assertSymbolFree, SYMBOL_SENT_STATUSES, withSymbolLock } from './launch-symbols.mjs'
import { assertWalletAllowed } from './blocked-wallets.mjs'
import { createMeteoraLauncher, unsignedLaunchBase64 } from './meteora-launch.mjs'
import { bundleDigest, bundleError, publicBundleAttempt } from './launch-bundle-store.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AMOUNT = /^(0|[1-9]\d{0,19})$/
const MAX_U64 = 18446744073709551615n
const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function exactKeys(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object) || Object.keys(object).some(key => !keys.includes(key))) {
    throw bundleError('LAUNCH_BUNDLE_REQUEST_INVALID')
  }
}
function amount(value, positive = false) {
  if (typeof value !== 'string' || !AMOUNT.test(value) || BigInt(value)>MAX_U64 || (positive && BigInt(value)===0n)) throw bundleError('LAUNCH_BUNDLE_AMOUNT_INVALID')
  return value
}
function wallet(value) {
  try { const pubkey = new PublicKey(value), key = pubkey.toBase58(); if (key !== value || !PublicKey.isOnCurve(pubkey.toBytes())) throw Error(); assertWalletAllowed(key); return key }
  catch { throw bundleError('LAUNCH_BUNDLE_WALLET_INVALID') }
}
export function validateBundleRequest(input) {
  exactKeys(input,['repositoryUrl','repoId','tokenName','tokenSymbol','tokenImage','launcherWallet','initialBuyLamports','buys','tipLamports'])
  if (typeof input.repoId !== 'string' || !/^[1-9]\d{0,15}$/.test(input.repoId)) throw bundleError('LAUNCH_BUNDLE_REPOSITORY_INVALID')
  assertGithubRepoId(input.repoId)
  if (typeof input.repositoryUrl !== 'string' || input.repositoryUrl.length>256 || typeof input.tokenName !== 'string' ||
      !input.tokenName.trim() || Buffer.byteLength(input.tokenName)>32 || typeof input.tokenSymbol !== 'string' || !/^[A-Za-z0-9]{1,10}$/.test(input.tokenSymbol) ||
      typeof input.tokenImage !== 'string' || input.tokenImage.length>530000) throw bundleError('LAUNCH_BUNDLE_METADATA_INVALID')
  if (!Array.isArray(input.buys) || input.buys.length>4) throw bundleError('LAUNCH_BUNDLE_PACKET_LIMIT')
  const launcherWallet=wallet(input.launcherWallet), seen=new Set([launcherWallet])
  const buys=input.buys.map(buy=>{
    exactKeys(buy,['wallet','inputLamports','slippageBps'])
    const owner=wallet(buy.wallet)
    if (seen.has(owner)) throw bundleError('LAUNCH_BUNDLE_DUPLICATE_WALLET')
    seen.add(owner)
    if (!Number.isSafeInteger(buy.slippageBps) || buy.slippageBps<0 || buy.slippageBps>1000) throw bundleError('LAUNCH_BUNDLE_SLIPPAGE_INVALID')
    return {wallet:owner,inputLamports:amount(buy.inputLamports,true),slippageBps:buy.slippageBps}
  })
  const tipLamports=amount(input.tipLamports,true)
  if (BigInt(tipLamports)<1000n || BigInt(tipLamports)>10000000n) throw bundleError('LAUNCH_BUNDLE_TIP_INVALID')
  return {...input,launcherWallet,initialBuyLamports:amount(input.initialBuyLamports,true),buys,tipLamports}
}

// Dependencies make dispatch, repository verification and chain evidence independently testable; production always
// supplies the canonical coordinator/guards below. No store or recovery method owns a relay send primitive.
export function createLaunchBundleService({ store, prepareAttempt, validateAndCosign, refresh, relay, reconcile, creator, now=Date.now }) {
  const identify=(clientId,attemptId)=>{
    if (typeof clientId!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(clientId) || !UUID.test(attemptId ?? '')) throw bundleError('LAUNCH_BUNDLE_NOT_FOUND',404)
  }
  const read=async(clientId,attemptId)=>{
    identify(clientId,attemptId)
    const row=await store.read(clientId,attemptId)
    if (!row) throw bundleError('LAUNCH_BUNDLE_NOT_FOUND',404)
    return row
  }
  return {
    async prepare({clientId,idempotencyKey,request}) {
      identify(clientId,idempotencyKey)
      idempotencyKey=idempotencyKey.toLowerCase()
      request=validateBundleRequest(request)
      await store.expireUnsigned()
      const requestDigest=bundleDigest(request)
      return store.withRequestLock(clientId,idempotencyKey,async()=>{
        const existing=await store.findRequest(clientId,idempotencyKey)
        if(existing) {
          if(existing.requestDigest!==requestDigest) throw bundleError('LAUNCH_BUNDLE_IDEMPOTENCY_CONFLICT',409)
          return publicBundleAttempt(existing.state==='prepared' ? await store.expire(existing) : existing)
        }
        const attemptId=randomUUID()
        const row=await prepareAttempt({attemptId,clientId,idempotencyKey,request,requestDigest,store})
        return publicBundleAttempt(row)
      })
    },
    async submit({clientId,attemptId,manifestDigest,walletSignedTransactions}) {
      identify(clientId,attemptId)
      attemptId=attemptId.toLowerCase()
      if(!/^[a-f0-9]{64}$/.test(manifestDigest??'') || !Array.isArray(walletSignedTransactions) || walletSignedTransactions.length<1 ||
        walletSignedTransactions.length>5 || walletSignedTransactions.some(value=>typeof value!=='string'||value.length>1800)) throw bundleError('LAUNCH_BUNDLE_SIGNATURES_INVALID')
      return store.withAttemptLock(attemptId,async()=>{
        let row=await read(clientId,attemptId)
        if(row.manifestDigest!==manifestDigest) throw bundleError('LAUNCH_BUNDLE_MANIFEST_CHANGED',409)
        const submitDigest=bundleDigest({manifestDigest,walletSignedTransactions})
        if(row.signedTransactions) {
          if(row.submitDigest!==submitDigest) throw bundleError('LAUNCH_BUNDLE_SIGNATURES_CHANGED',409)
          // This includes a crash after persistence but before dispatch. A retry is a receipt lookup, never a send.
          return publicBundleAttempt(row)
        }
        if(row.state!=='prepared' || new Date(row.expiresAt).getTime()<=now()) {
          await store.expire(row); throw bundleError('LAUNCH_BUNDLE_EXPIRED',409)
        }
        row=await store.withRepositoryLock(row.githubRepoId,async db=>{
          await refresh(row,db)
          return withSymbolLock(db,row.request.tokenSymbol,async()=>{
            await assertSymbolFree(db,{symbol:row.request.tokenSymbol,githubRepoId:row.githubRepoId,statuses:SYMBOL_SENT_STATUSES})
            const signed=validateAndCosign({manifest:row.manifest,transactions:row.transactions.map(value=>Transaction.from(Buffer.from(value,'base64'))),
              walletSignedTransactions,creator,mintSecretKey:store.openSecret(row)})
            return store.commitSigned(row,{...signed,submitDigest},db)
          })
        })
        // The marker is committed before network I/O; crashes and transport uncertainty cannot result in a second POST.
        await store.markDispatch(row)
        try {
          const bundleId=await relay(row.signedTransactions)
          row=await store.outcome(row,{state:'acknowledged',bundleId})
        } catch {
          row=await store.outcome(row,{state:'unknown',errorCode:'LAUNCH_BUNDLE_RELAY_UNCERTAIN'})
        }
        return publicBundleAttempt(row)
      })
    },
    async cancel({clientId,attemptId}) {
      identify(clientId,attemptId)
      attemptId=attemptId.toLowerCase()
      return store.withAttemptLock(attemptId,async()=>{
        const row=await read(clientId,attemptId)
        if(row.signedTransactions) throw bundleError('LAUNCH_BUNDLE_ALREADY_SIGNED',409)
        return publicBundleAttempt(await store.cancel(row))
      })
    },
    async get({clientId,attemptId}) {
      identify(clientId,attemptId)
      attemptId=attemptId.toLowerCase()
      return store.withAttemptLock(attemptId,async()=>{
        let row=await read(clientId,attemptId)
        if(row.state==='prepared') row=await store.expire(row)
        else if(row.signedTransactions && row.state!=='finalized') {
          // RPC/read failures preserve the persisted evidence and reservation. Never turn uncertainty into a retry.
          try { const outcome=await reconcile(row); if(outcome) row=await store.outcome(row,outcome) } catch {}
        }
        return publicBundleAttempt(row)
      })
    },
  }
}

export function createCanonicalBundlePreparation({pool,builder,connection,config,creator,metadataOrigin,fetchImpl=fetch,
  discoveryEnabled=false,builderAllocationEnabled=false,verificationBonusLamports=null}) {
  return async({attemptId,clientId,idempotencyKey,request,requestDigest,store})=>{
    let repository=await resolvePublicRepository(request.repositoryUrl,fetchImpl)
    if(String(repository.githubRepoId)!==request.repoId) throw bundleError('LAUNCH_BUNDLE_REPOSITORY_CHANGED',409)
    await assertLaunchAllowed(pool,request.repoId)
    await persistLaunchRepository(pool,repository)
    await checkLaunchLineage({pool,repo:repository,fetchImpl})
    const standalone=createMeteoraLauncher({connection,config,creator,metadataOrigin})
    let built,stored
    const coordinator=createLaunchCoordinator({pool,fetchImpl,discoveryEnabled,builderAllocationEnabled,verificationBonusLamports,refuseTakenSymbols:true,validateImage:validateReviewedTokenImage,
      source:{kind:'github',resolve:async url=>{
        repository=await resolvePublicRepository(url,fetchImpl)
        if(String(repository.githubRepoId)!==request.repoId) throw bundleError('LAUNCH_BUNDLE_REPOSITORY_CHANGED',409)
        return repository
      }},
      pendingReview:market=>createLaunchSessionStore({pool}).pending(market.id),
      launcher:{creatorWallet:creator.publicKey.toBase58(),inspect:standalone.inspect,prepare:async()=>{
        built=await builder.prepare({request,repository,attemptId})
        return built
      }}})
    await coordinator.prepareLaunch({...request,launchGuard:async()=>assertLaunchAllowed(pool,request.repoId),onPrepared:async({market})=>{
      stored=await store.create({attemptId,clientId,idempotencyKey,request,requestDigest,market,manifest:built.manifest,
        transactions:built.transactions.map(unsignedLaunchBase64),mintSecretKey:built.mintSecretKey})
    }})
    if(!stored) throw bundleError('LAUNCH_BUNDLE_REPOSITORY_ALREADY_LAUNCHED',409)
    return stored
  }
}

export function createBundleRefresh({connection,pool,creator,config,fetchImpl=fetch,now=Date.now}) {
  return async(row,db)=>{
    const manifest=row.manifest
    if(manifest.deployment.config!==String(config)||manifest.deployment.creator!==creator.publicKey.toBase58()||new Date(row.expiresAt).getTime()<=now())
      throw bundleError('LAUNCH_BUNDLE_REVIEW_EXPIRED',409)
    const [genesis,height,valid,account,repository]=await Promise.all([
      connection.getGenesisHash(),connection.getBlockHeight('confirmed'),connection.isBlockhashValid(manifest.blockhash,{commitment:'confirmed'}),
      connection.getAccountInfo(new PublicKey(config),'confirmed'),resolvePublicRepository(row.request.repositoryUrl,fetchImpl),
    ])
    if(genesis!==MAINNET||genesis!==manifest.deployment.genesisHash||BigInt(height)+3n>BigInt(manifest.lastValidBlockHeight)||valid.value!==true)
      throw bundleError('LAUNCH_BUNDLE_BLOCKHASH_EXPIRED',409)
    if(!account||account.owner.toBase58()!==manifest.deployment.dbcProgram||hash(account.data)!==manifest.deployment.configDataSha256)
      throw bundleError('LAUNCH_BUNDLE_CONFIG_CHANGED',409)
    if(String(repository.githubRepoId)!==row.githubRepoId) throw bundleError('LAUNCH_BUNDLE_REPOSITORY_CHANGED',409)
    await assertLaunchAllowed(db,row.githubRepoId)
    await checkLaunchLineage({pool,repo:repository,fetchImpl})
    await assertScheduleAllows(db,row.githubRepoId,{wallet:row.request.launcherWallet,initialBuyLamports:row.request.initialBuyLamports,bundle:false,earlyAccess:false})
    for(const packet of manifest.packets) {
      assertWalletAllowed(packet.owner)
      const balance=await connection.getBalance(new PublicKey(packet.owner),'confirmed')
      if(!Number.isSafeInteger(balance)||BigInt(balance)<BigInt(packet.maxDebitLamports)) throw bundleError('LAUNCH_BUNDLE_BALANCE_CHANGED',409)
    }
    // GitHub/lineage and wallet reads can consume the review window. Check height again immediately before signing.
    if(now()>=new Date(row.expiresAt).getTime()||BigInt(await connection.getBlockHeight('confirmed'))+3n>BigInt(manifest.lastValidBlockHeight))
      throw bundleError('LAUNCH_BUNDLE_BLOCKHASH_EXPIRED',409)
  }
}

export function createBundleReconciler({connection,indexer}) {
  return async row=>{
    const statuses=(await connection.getSignatureStatuses(row.signatures,{searchTransactionHistory:true})).value
    if(statuses.length!==row.signatures.length) return null
    const any=statuses.some(Boolean)
    if(!statuses.every(status=>status?.confirmationStatus==='finalized'&&!status.err))
      return any?{state:'partial',errorCode:statuses.some(status=>status?.err)?'LAUNCH_BUNDLE_PACKET_FAILED':null}:null
    const slots=[]
    for(let index=0;index<row.signatures.length;index++) {
      const tx=await connection.getTransaction(row.signatures[index],{commitment:'finalized',maxSupportedTransactionVersion:0})
      const saved=Transaction.from(Buffer.from(row.signedTransactions[index],'base64'))
      if(!tx||tx.meta?.err||!Buffer.from(tx.transaction.message.serialize()).equals(saved.serializeMessage())||
        tx.transaction.signatures.length!==saved.signatures.length||tx.transaction.signatures.some((signature,i)=>signature!==bs58.encode(saved.signatures[i].signature)))
        return {state:'partial',errorCode:'LAUNCH_BUNDLE_EVIDENCE_PENDING'}
      slots.push(tx.slot)
    }
    if(slots.some(slot=>!Number.isSafeInteger(slot)||slot!==slots[0])) return {state:'partial',errorCode:'LAUNCH_BUNDLE_ORDER_PENDING'}
    const block=await connection.getBlock(slots[0],{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:0})
    const positions=row.signatures.map(signature=>block?.signatures?.indexOf(signature)??-1)
    if(positions.some((position,index)=>position<0||(index>0&&position<=positions[index-1]))) return {state:'partial',errorCode:'LAUNCH_BUNDLE_ORDER_PENDING'}
    const indexed=await indexer.processMarket(BigInt(row.githubRepoId))
    if(!['indexed','verified','recovered'].includes(indexed.state)) return {state:'partial',errorCode:'LAUNCH_BUNDLE_INDEX_PENDING'}
    return {state:'finalized'}
  }
}
