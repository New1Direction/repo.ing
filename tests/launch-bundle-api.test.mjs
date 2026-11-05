import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { validateReviewedTokenImage } from '../src/token-image.mjs'
import { Keypair } from '@solana/web3.js'
import { createLaunchBundleApi, createJitoBundleRelay, readJitoTipRecipient } from '../src/launch-bundle-api.mjs'
import { validateBundleRequest } from '../src/launch-bundle-service.mjs'
const token='test-api-token-with-thirty-two-characters-minimum'
const env={REPOING_LAUNCH_BUNDLES_ENABLED:'true',REPOING_LAUNCH_BUNDLES_API_TOKEN:token,REPOING_LAUNCH_BUNDLES_CLIENT_ID:'operator-test'}
const req=(body={},auth=token)=>new Request('https://repo.ing/api/v2/launch-bundles/prepare',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${auth}`},body:JSON.stringify(body)})
const testRequest=()=>({repositoryUrl:'https://github.com/example/repo',repoId:'123',tokenName:'Repo',tokenSymbol:'REPO',tokenImage:'image',
  launcherWallet:Keypair.generate().publicKey.toBase58(),initialBuyLamports:'1000000',buys:[],tipLamports:'1000'})
test('disabled or unauthorized requests cannot load secrets, prepare, or send',async()=>{
  let calls=0
  const createService=()=>{calls++;throw Error('must not load')}
  let api=createLaunchBundleApi({createService,env:()=>({...env,REPOING_LAUNCH_BUNDLES_ENABLED:'false'})})
  assert.equal((await api(req(),{action:'prepare'})).status,503)
  api=createLaunchBundleApi({createService,env:()=>env})
  assert.equal((await api(req({},'wrong'),{action:'prepare'})).status,401)
  assert.equal(calls,0)
})
test('authenticated recovery works with new launch gate disabled and never calls prepare/submit',async()=>{
  let gets=0
  const api=createLaunchBundleApi({env:()=>({...env,REPOING_LAUNCH_BUNDLES_ENABLED:'false'}),createService:()=>({get:async({clientId})=>{
    assert.equal(clientId,'operator-test');gets++;return {state:'unknown'}
  }})})
  const response=await api(new Request('https://repo.ing/api/v2/launch-bundles/id',{headers:{Authorization:`Bearer ${token}`}}),{action:'get',attemptId:'id'})
  assert.equal(response.status,200);assert.equal(gets,1);assert.equal(response.headers.get('cache-control'),'no-store')
})
test('oversized/malformed requests and rate limits fail before service creation; exceptions do not leak secrets',async()=>{
  let calls=0
  const createService=()=>{calls++;throw Error('private-key-secret SQL postgres://password')}
  const api=createLaunchBundleApi({createService,env:()=>env})
  assert.equal((await api(req({unknown:true}),{action:'prepare'})).status,400)
  assert.equal((await api(req({request:'x'.repeat(600001)}),{action:'prepare'})).status,400)
  assert.equal(calls,0)
  const error=await api(req(),{action:'prepare'})
  assert.deepEqual(await error.json(),{errorCode:'LAUNCH_BUNDLE_REQUEST_FAILED'})
  const limited=createLaunchBundleApi({createService,env:()=>env,limiter:()=>({allowed:false,retryAfterSeconds:15})})
  const response=await limited(req(),{action:'prepare'});assert.equal(response.status,429);assert.equal(response.headers.get('Retry-After'),'15')
})
test('request constraints reject unsafe numbers, duplicate owners, excess packets, arbitrary config and token metadata URI',()=>{
  const valid=testRequest();assert.deepEqual(validateBundleRequest(valid),valid)
  for(const bad of [{...valid,initialBuyLamports:'1e9'},{...valid,initialBuyLamports:'0'},{...valid,tipLamports:'999'},
    {...valid,config:'injected'},{...valid,metadataURI:'https://evil.test'},{...valid,repoId:'4503599627370497'},
    {...valid,buys:[{wallet:valid.launcherWallet,inputLamports:'1',slippageBps:0}]},
    {...valid,buys:Array(5).fill({wallet:Keypair.generate().publicKey.toBase58(),inputLamports:'1',slippageBps:0})},
    {...valid,buys:[{wallet:Keypair.generate().publicKey.toBase58(),inputLamports:'1',slippageBps:1001}]}]) assert.throws(()=>validateBundleRequest(bad))
})
test('relay uses one fixed destination POST, rejects malformed acknowledgements and never retries',async()=>{
  const bodies=[]
  const relay=createJitoBundleRelay({fetchImpl:async(url,options)=>{
    assert.equal(url,'https://mainnet.block-engine.jito.wtf/api/v1/bundles');assert.equal(options.redirect,'error')
    bodies.push(JSON.parse(options.body));throw Error('timeout after accepted')
  }})
  await assert.rejects(()=>relay(['signed-wire']))
  assert.equal(bodies.length,1);assert.equal(bodies[0].method,'sendBundle')
  const ok=createJitoBundleRelay({fetchImpl:async()=>Response.json({result:'a'.repeat(64)})})
  assert.equal(await ok(['wire']),'a'.repeat(64))
  const bad=createJitoBundleRelay({fetchImpl:async()=>Response.json({result:'not-a-bundle-id'})})
  await assert.rejects(()=>bad(['wire']))
})
test('tip discovery uses read-only method and refuses malformed accounts',async()=>{
  const key=Keypair.generate().publicKey.toBase58()
  assert.equal(await readJitoTipRecipient({fetchImpl:async(url,options)=>{assert.equal(JSON.parse(options.body).method,'getTipAccounts');return Response.json({result:[key]})}}),key)
  await assert.rejects(()=>readJitoTipRecipient({fetchImpl:async()=>Response.json({result:['https://evil.test']})}))
})

test('reviewed image validator decodes bounded 512px PNG and preserves exact bytes; invalid PNG never passes',async()=>{
 const bytes=await sharp({create:{width:512,height:512,channels:3,background:'#123456'}}).withMetadata({density:100}).png().toBuffer()
 const image='data:image/png;base64,'+bytes.toString('base64')
 assert.equal(await validateReviewedTokenImage(image),image)
 for(const invalid of ['data:image/png;base64,AAAA',image.slice(0,-25),
  'data:image/png;base64,'+(await sharp({create:{width:64,height:64,channels:3,background:'#123456'}}).png().toBuffer()).toString('base64')])
  await assert.rejects(()=>validateReviewedTokenImage(invalid))
})
