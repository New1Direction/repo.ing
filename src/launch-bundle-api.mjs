import { createHash, timingSafeEqual } from 'node:crypto'
import { readLimitedBody } from './token-image.mjs'
import { createRequestLimiter } from './request-limiter.mjs'
import { bundleError } from './launch-bundle-store.mjs'

const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
const tokenHash=value=>createHash('sha256').update(value).digest()
const take=createRequestLimiter({limits:{prepare:{burst:10,perMinute:4},submit:{burst:20,perMinute:20},get:{burst:120,perMinute:120},cancel:{burst:20,perMinute:20}}})
export function authorizeLaunchBundle(request,env=process.env,{readOnly=false}={}) {
  if(!readOnly&&env.REPOING_LAUNCH_BUNDLES_ENABLED!=='true') throw bundleError('LAUNCH_BUNDLES_DISABLED',503)
  const token=env.REPOING_LAUNCH_BUNDLES_API_TOKEN,clientId=env.REPOING_LAUNCH_BUNDLES_CLIENT_ID
  if(typeof token!=='string'||token.length<32||!/^[-A-Za-z0-9_]{1,64}$/.test(clientId??'')) throw bundleError('LAUNCH_BUNDLES_UNAVAILABLE',503)
  const value=request.headers.get('authorization')??''
  if(value.length>2048||!value.startsWith('Bearer ')||!timingSafeEqual(tokenHash(value.slice(7)),tokenHash(token))) throw bundleError('LAUNCH_BUNDLES_UNAUTHORIZED',401)
  return clientId
}

// Config/credentials are only loaded by the supplied factory after authorization. Error output never contains exception
// messages, RPC URLs, headers, SQL, signed wires, or private mint bytes.
export function createLaunchBundleApi({createService,env=()=>process.env,limiter=take}) {
  return async function handle(request,{action,attemptId}={}) {
    try {
      const clientId=authorizeLaunchBundle(request,env(),{readOnly:action==='get'||action==='cancel'})
      if(!['prepare','submit','get','cancel'].includes(action)) throw bundleError('LAUNCH_BUNDLE_NOT_FOUND',404)
      const allowed=limiter(action,clientId)
      if(!allowed.allowed) return Response.json({errorCode:'LAUNCH_BUNDLE_RATE_LIMITED'},{status:429,headers:{...headers,'Retry-After':String(allowed.retryAfterSeconds)}})
      let body={}
      if(action!=='get'&&(action!=='cancel'||request.body!==null)) {
        if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw bundleError('LAUNCH_BUNDLE_CONTENT_TYPE',415)
        try { body=JSON.parse((await readLimitedBody(request,action==='prepare'?600_000:16_000)).toString('utf8')) }
        catch { throw bundleError('LAUNCH_BUNDLE_BODY_INVALID') }
        const keys=action==='prepare'?['idempotencyKey','request']:action==='submit'?['manifestDigest','walletSignedTransactions']:[]
        if(!body||Array.isArray(body)||typeof body!=='object'||Object.keys(body).some(key=>!keys.includes(key))) throw bundleError('LAUNCH_BUNDLE_BODY_INVALID')
      }
      const service=await createService(request)
      const result=action==='prepare'?await service.prepare({clientId,...body}):action==='submit'?await service.submit({clientId,attemptId,...body}):action==='cancel'?await service.cancel({clientId,attemptId}):await service.get({clientId,attemptId})
      return Response.json(result,{headers})
    } catch(error) {
      const code=typeof error?.code==='string'&&/^(LAUNCH_BUNDLE[A-Z_]*|SYMBOL_TAKEN|MAINTAINER_OPTED_OUT|COPY_OF_LAUNCHED_REPOSITORY)$/.test(error.code)
        ?error.code:'LAUNCH_BUNDLE_REQUEST_FAILED'
      const status=Number.isInteger(error?.status)&&error.status>=400&&error.status<=599?error.status:400
      return Response.json({errorCode:code},{status,headers})
    }
  }
}

export function createJitoBundleRelay({fetchImpl=fetch,authToken=null}={}) {
  return async signedTransactions=>{
    const response=await fetchImpl('https://mainnet.block-engine.jito.wtf/api/v1/bundles',{
      method:'POST',headers:{'content-type':'application/json',...(authToken?{'x-jito-auth':authToken}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'sendBundle',params:[signedTransactions,{encoding:'base64'}]}),
      redirect:'error',signal:AbortSignal.timeout(10_000),
    })
    if(!response.ok) throw bundleError('LAUNCH_BUNDLE_RELAY_UNCERTAIN',502)
    let value
    try { value=JSON.parse((await readLimitedBody(response,16_000)).toString('utf8')) } catch { throw bundleError('LAUNCH_BUNDLE_RELAY_UNCERTAIN',502) }
    if(value.error||typeof value.result!=='string'||!/^[a-fA-F0-9]{64}$/.test(value.result)) throw bundleError('LAUNCH_BUNDLE_RELAY_UNCERTAIN',502)
    return value.result.toLowerCase()
  }
}

// Read-only relay discovery. The destination is fixed, and responses are bounded and parsed as signing public keys.
export async function readJitoTipRecipient({fetchImpl=fetch}={}) {
  const response=await fetchImpl('https://mainnet.block-engine.jito.wtf/api/v1/bundles',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getTipAccounts',params:[]}),
    redirect:'error',signal:AbortSignal.timeout(5000)})
  if(!response.ok) throw bundleError('LAUNCH_BUNDLE_TIP_UNAVAILABLE',503)
  const value=JSON.parse((await readLimitedBody(response,16_000)).toString('utf8'))
  if(value.error||!Array.isArray(value.result)||value.result.length<1||value.result.length>32||
    value.result.some(key=>typeof key!=='string'||! /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key))) throw bundleError('LAUNCH_BUNDLE_TIP_UNAVAILABLE',503)
  return value.result[0]
}
