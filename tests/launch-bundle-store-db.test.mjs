import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import pg from 'pg'
import sharp from 'sharp'
import bs58 from 'bs58'
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js'
import { createLaunchBundleStore, bundleSecretKey, bundleDigest, assertNoActiveLaunchBundle, expireUnsignedLaunchBundles } from '../src/launch-bundle-store.mjs'
import { createLaunchBundleService, createBundleReconciler, createCanonicalBundlePreparation } from '../src/launch-bundle-service.mjs'
import { releaseExpiredLaunch } from '../src/launch-expiry.mjs'
import { createLaunchCoordinator } from '../src/launch-coordinator.mjs'
const databaseUrl=process.env.LAUNCH_BUNDLES_TEST_DATABASE_URL
if(databaseUrl) {
 const url=new URL(databaseUrl)
 if(!['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/repoing_launch_bundles_test') throw Error('Use disposable local repoing_launch_bundles_test')
}
const suite=databaseUrl?test:test.skip
const pool=databaseUrl?new pg.Pool({connectionString:databaseUrl}):null
const replica=databaseUrl?new pg.Pool({connectionString:databaseUrl}):null
const owner=Keypair.generate(),creator=Keypair.generate(),mint=Keypair.generate()
const key=bundleSecretKey(creator.secretKey)
const store=pool?createLaunchBundleStore({pool,key}):null
const replicaStore=replica?createLaunchBundleStore({pool:replica,key}):null
const request=()=>({repositoryUrl:'https://github.com/example/repo',repoId:'123',tokenName:'Repo',tokenSymbol:'REPO',tokenImage:'image',
 launcherWallet:owner.publicKey.toBase58(),initialBuyLamports:'1000000',buys:[],tipLamports:'1000'})
const tx=new Transaction({feePayer:owner.publicKey,recentBlockhash:Keypair.generate().publicKey.toBase58()})
 .add(SystemProgram.transfer({fromPubkey:owner.publicKey,toPubkey:mint.publicKey,lamports:1}))
const unsigned=tx.serialize({requireAllSignatures:false,verifySignatures:false}).toString('base64')
tx.sign(owner)
const signed=tx.serialize().toString('base64'),signature=bs58.encode(tx.signature)
if(pool) {
 test.beforeEach(async()=>pool.query('truncate markets,repositories restart identity cascade'))
 test.after(async()=>{await pool.end();await replica.end()})
}
async function prepareAttempt(args) {
 await pool.query(`insert into repositories(github_repo_id,owner,name,full_name,stars,forks,archived,github_updated_at)
 values(123,'example','repo','example/repo',10,0,false,now()) on conflict do nothing`)
 const {rows:[market]}=await pool.query(`insert into markets(github_repo_id,status,launcher_wallet,creator_wallet,token_name,token_symbol,mint,pool)
 values(123,'prepared',$1,$2,'Repo','REPO',$3,$4) returning id,github_repo_id as "githubRepoId",mint`,
 [owner.publicKey.toBase58(),creator.publicKey.toBase58(),mint.publicKey.toBase58(),Keypair.generate().publicKey.toBase58()])
 return args.store.create({...args,market,manifest:{protocolVersion:1,attemptId:args.attemptId,expiresAt:new Date(Date.now()+120000).toISOString(),packets:[]},
 transactions:[unsigned],mintSecretKey:mint.secretKey})
}
function service(overrides={}) {
 return createLaunchBundleService({store,prepareAttempt,creator,refresh:async()=>{},validateAndCosign:()=>({signedTransactions:[signed],signatures:[signature]}),
 relay:async()=> 'a'.repeat(64),reconcile:async()=>null,...overrides})
}
const make=api=>api.prepare({clientId:'operator',idempotencyKey:randomUUID(),request:request()})
const submit=(api,prepared)=>api.submit({clientId:'operator',attemptId:prepared.attemptId,manifestDigest:prepared.manifestDigest,walletSignedTransactions:[signed]})
suite('prepare replay across replicas preserves exact mint/manifest and conflicts on changed request',async()=>{
 const api=service(),idempotencyKey=randomUUID(),input={clientId:'operator',idempotencyKey,request:request()}
 const [a,b]=await Promise.all([api.prepare(input),service({store:replicaStore}).prepare(input)])
 assert.equal(a.attemptId,b.attemptId);assert.equal(a.manifestJSON,b.manifestJSON)
 assert.equal(a.manifestDigest,createHash('sha256').update(a.manifestJSON).digest('hex'))
 assert.equal((await pool.query('select count(*) from launch_bundle_attempts')).rows[0].count,'1')
 await assert.rejects(()=>api.prepare({...input,request:{...input.request,tipLamports:'2000'}}),/IDEMPOTENCY_CONFLICT/)
 const persisted=await store.read('operator',a.attemptId)
 assert.deepEqual(store.openSecret(persisted),mint.secretKey)
 assert.ok(!persisted.mintSecret.includes(Buffer.from(mint.secretKey).toString('base64')))
 await assert.rejects(()=>api.get({clientId:'someone-else',attemptId:a.attemptId}),/NOT_FOUND/)
})
suite('signed bytes and canonical signature commit before relay; concurrent retries never dispatch twice',async()=>{
 let sends=0
 const relay=async wires=>{
  sends++;assert.deepEqual(wires,[signed])
  const row=(await pool.query('select state,signed_transactions,mint_secret,dispatch_started_at from launch_bundle_attempts')).rows[0]
  assert.equal(row.state,'submitting');assert.deepEqual(row.signed_transactions,[signed]);assert.equal(row.mint_secret,null);assert.ok(row.dispatch_started_at)
  assert.equal((await pool.query('select launch_signature from markets')).rows[0].launch_signature,signature)
  throw Error('lost acknowledgement after relay received bytes')
 }
 const api=service({relay}),prepared=await make(api)
 const results=await Promise.all([submit(api,prepared),submit(service({store:replicaStore,relay}),prepared)])
 assert.equal(sends,1);assert.ok(results.every(result=>result.state==='unknown'))
 await assert.rejects(()=>api.submit({clientId:'operator',attemptId:prepared.attemptId,manifestDigest:prepared.manifestDigest,walletSignedTransactions:[unsigned]}),/SIGNATURES_CHANGED/)
 await api.get({clientId:'operator',attemptId:prepared.attemptId});assert.equal(sends,1)
})
suite('crash after signed commit before dispatch preserves evidence; retries and GET never send',async()=>{
 let sends=0
 const api=service({store:{...store,markDispatch:async()=>{throw Error('process crash')}},relay:async()=>{sends++}})
 const prepared=await make(api)
 await assert.rejects(()=>submit(api,prepared),/process crash/)
 const row=await store.read('operator',prepared.attemptId);assert.equal(row.state,'signed');assert.deepEqual(row.signedTransactions,[signed])
 const restart=service({relay:async()=>{sends++}})
 assert.equal((await submit(restart,prepared)).state,'signed')
 await restart.get({clientId:'operator',attemptId:prepared.attemptId});assert.equal(sends,0)
 await assert.rejects(()=>assertNoActiveLaunchBundle(pool,'123'),/IN_PROGRESS/)
})
suite('unsigned expiry releases matching market; signed expiry never releases, including manual recovery',async()=>{
 let api=service(),prepared=await make(api)
 await pool.query("update launch_bundle_attempts set created_at=now()-interval '3 minutes',expires_at=now()-interval '1 minute'")
 assert.equal((await api.get({clientId:'operator',attemptId:prepared.attemptId})).state,'expired')
 assert.equal((await pool.query('select status from markets')).rows[0].status,'failed')
 await assertNoActiveLaunchBundle(pool,'123')
 await pool.query('truncate markets,repositories restart identity cascade')
 prepared=await make(api);await submit(api,prepared)
 await pool.query("update launch_bundle_attempts set created_at=now()-interval '3 minutes',expires_at=now()-interval '1 minute'")
 await api.get({clientId:'operator',attemptId:prepared.attemptId})
 await assert.rejects(()=>assertNoActiveLaunchBundle(pool,'123'),/IN_PROGRESS/)
 const client=await pool.connect()
 try {await assert.rejects(()=>releaseExpiredLaunch(client,{github_repo_id:'123'},{},'test'),/IN_PROGRESS/)}finally{client.release()}
})
suite('canonical website coordinator refuses to replace an active API reservation',async()=>{
 await make(service())
 const coordinator=createLaunchCoordinator({pool,launcher:{creatorWallet:creator.publicKey.toBase58(),prepare:async()=>{throw Error('must never prepare')}},fetchImpl:async()=>({ok:true,json:async()=>({
  id:123,name:'repo',full_name:'example/repo',owner:{login:'example'},stargazers_count:10,forks_count:0,archived:false,private:false,visibility:'public',updated_at:'2026-01-01T00:00:00Z'
 })})})
 await assert.rejects(()=>coordinator.prepareLaunch({...request(),tokenImage:null}),/IN_PROGRESS/)
})
suite('signed journal transaction rolls back entirely if canonical reservation changed',async()=>{
 const api=service(),prepared=await make(api),row=await store.read('operator',prepared.attemptId)
 await pool.query("update markets set status='failed'")
 await assert.rejects(()=>store.withRepositoryLock('123',db=>store.commitSigned(row,{signedTransactions:[signed],signatures:[signature],submitDigest:bundleDigest({signed})},db)),/RESERVATION_CHANGED/)
 const unchanged=await store.read('operator',prepared.attemptId);assert.equal(unchanged.state,'prepared');assert.equal(unchanged.signedTransactions,null);assert.ok(unchanged.mintSecret)
})
test('read-only reconciliation requires all finalized messages and canonical indexing',async()=>{
 let indexed=0
 const row={signatures:[signature],signedTransactions:[signed],githubRepoId:'123'}
 const connection={getSignatureStatuses:async()=>({value:[{confirmationStatus:'confirmed',err:null}]}),getTransaction:async()=>({slot:42,meta:{err:null},transaction:{message:tx.compileMessage(),signatures:[signature]}}),getBlock:async()=>({signatures:[signature]})}
 const indexer={processMarket:async()=>{indexed++;return {state:'indexed'}}}
 const reconcile=createBundleReconciler({connection,indexer})
 assert.equal((await reconcile(row)).state,'partial');assert.equal(indexed,0)
 connection.getSignatureStatuses=async()=>({value:[{confirmationStatus:'finalized',err:null}]})
 assert.equal((await reconcile(row)).state,'finalized');assert.equal(indexed,1)
 connection.getTransaction=async()=>null
 assert.equal((await reconcile(row)).state,'partial');assert.equal(indexed,1)
})

suite('unsigned cancellation releases matching reservation and never cancels signed artifacts',async()=>{
 const api=service(),prepared=await make(api)
 assert.equal((await api.cancel({clientId:'operator',attemptId:prepared.attemptId})).state,'cancelled')
 assert.equal((await pool.query('select status from markets')).rows[0].status,'failed')
 await assertNoActiveLaunchBundle(pool,'123')
 await pool.query('truncate markets,repositories restart identity cascade')
 const other=await make(api);await submit(api,other)
 await assert.rejects(()=>api.cancel({clientId:'operator',attemptId:other.attemptId}),/ALREADY_SIGNED/)
 assert.equal((await store.read('operator',other.attemptId)).state,'acknowledged')
})
suite('canonical preparation preserves the exact reviewed PNG hash in served market metadata',async()=>{
 const image='data:image/png;base64,'+(await sharp({create:{width:512,height:512,channels:3,background:'#123456'}}).withMetadata({density:100}).png().toBuffer()).toString('base64')
 const req={...request(),tokenImage:image},mintKey=Keypair.generate()
 const fetchImpl=async url=>url.includes('/commits')?{ok:true,headers:new Headers(),json:async()=>[{sha:'a'.repeat(40)}]}:{ok:true,json:async()=>({
  id:123,name:'repo',full_name:'example/repo',owner:{login:'example'},stargazers_count:10,forks_count:0,archived:false,private:false,visibility:'public',updated_at:'2026-01-01T00:00:00Z'
 })}
 const builder={prepare:async({attemptId,request})=>({mint:mintKey.publicKey.toBase58(),pool:Keypair.generate().publicKey.toBase58(),blockhash:tx.recentBlockhash,lastValidBlockHeight:999n,
  mintSecretKey:mintKey.secretKey,transactions:[Transaction.from(Buffer.from(unsigned,'base64'))],manifest:{attemptId,expiresAt:new Date(Date.now()+120000).toISOString(),
   metadata:{imageSha256:createHash('sha256').update(Buffer.from(request.tokenImage.split(',')[1],'base64')).digest('hex')}}})}
 const prepareAttempt=createCanonicalBundlePreparation({pool,builder,connection:{},config:Keypair.generate().publicKey.toBase58(),creator,metadataOrigin:'https://repo.ing',fetchImpl})
 const api=service({prepareAttempt})
 const response=await api.prepare({clientId:'operator',idempotencyKey:randomUUID(),request:req})
 const storedImage=(await pool.query('select token_image from markets')).rows[0].token_image
 assert.equal(storedImage,image)
 assert.equal(JSON.parse(response.manifestJSON).metadata.imageSha256,createHash('sha256').update(Buffer.from(storedImage.split(',')[1],'base64')).digest('hex'))
})

suite('background expiry clears abandoned unsigned secrets while preserving signed recovery packets',async()=>{
 const api=service(),prepared=await make(api)
 await pool.query("update launch_bundle_attempts set created_at=now()-interval '3 minutes',expires_at=now()-interval '1 minute'")
 assert.deepEqual(await expireUnsignedLaunchBundles(pool),{expired:1,released:1})
 const expired=await store.read('operator',prepared.attemptId);assert.equal(expired.mintSecret,null);assert.equal(expired.state,'expired')
 await pool.query('truncate markets,repositories restart identity cascade')
 const other=await make(api);await submit(api,other)
 await pool.query("update launch_bundle_attempts set created_at=now()-interval '3 minutes',expires_at=now()-interval '1 minute'")
 assert.deepEqual(await expireUnsignedLaunchBundles(pool),{expired:0,released:0})
 assert.deepEqual((await store.read('operator',other.attemptId)).signedTransactions,[signed])
})
test('finalization refuses mismatched signatures, different slots and reversed bundle ordering',async()=>{
 const tx2=new Transaction({feePayer:owner.publicKey,recentBlockhash:tx.recentBlockhash}).add(SystemProgram.transfer({fromPubkey:owner.publicKey,toPubkey:mint.publicKey,lamports:2}));tx2.sign(owner)
 const signature2=bs58.encode(tx2.signature),row={signatures:[signature,signature2],signedTransactions:[signed,tx2.serialize().toString('base64')],githubRepoId:'123'}
 let mode='signatures',indexed=0
 const connection={getSignatureStatuses:async()=>({value:row.signatures.map(()=>({confirmationStatus:'finalized',err:null}))}),
  getTransaction:async sig=>({slot:mode==='slots'&&sig===signature2?43:42,meta:{err:null},transaction:{message:(sig===signature?tx:tx2).compileMessage(),signatures:[mode==='signatures'?signature2:sig]}}),
  getBlock:async()=>({signatures:mode==='order'?[signature2,signature]:row.signatures})}
 const reconcile=createBundleReconciler({connection,indexer:{processMarket:async()=>{indexed++;return {state:'indexed'}}}})
 for(mode of ['signatures','slots','order'])assert.equal((await reconcile(row)).state,'partial')
 assert.equal(indexed,0);mode='valid';assert.equal((await reconcile(row)).state,'finalized');assert.equal(indexed,1)
})
