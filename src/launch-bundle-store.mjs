import { createHash, createHmac } from 'node:crypto'
import { openMintSecret, sealMintSecret } from './launch-sessions.mjs'

export const BUNDLE_PROTOCOL_VERSION = 1
export const BUNDLE_ACTIVE_STATES = Object.freeze(['prepared', 'signed', 'submitting', 'acknowledged', 'unknown', 'partial', 'finalized'])
export const bundleDigest = value => createHash('sha256').update(canonicalBundleJson(value)).digest('hex')
export function canonicalBundleJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalBundleJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalBundleJson(value[key])}`).join(',')}}`
}
export const bundleSecretKey = creatorSecretKey => createHmac('sha256', Buffer.from(creatorSecretKey))
  .update('repo.ing launch bundle mint encryption v1').digest()
export const bundleError = (code, status = 400) => Object.assign(new Error(code), { code, status })

const COLUMNS = `id as "attemptId", client_id as "clientId", idempotency_key as "idempotencyKey", request_digest as "requestDigest",
  request, market_id::text as "marketId", github_repo_id::text as "githubRepoId", mint, state, manifest,
  manifest_json as "manifestJSON", manifest_digest as "manifestDigest", transactions, mint_secret as "mintSecret", signed_transactions as "signedTransactions",
  signatures, submit_digest as "submitDigest", bundle_id as "bundleId", error_code as "errorCode",
  dispatch_started_at as "dispatchStartedAt", expires_at as "expiresAt", created_at as "createdAt"`

export function publicBundleAttempt(row) {
  return { protocolVersion: BUNDLE_PROTOCOL_VERSION, attemptId: row.attemptId, state: row.state, manifestJSON: row.manifestJSON,
    manifestDigest: row.manifestDigest, transactions: row.transactions, signedTransactions: row.signedTransactions ?? null,
    signatures: row.signatures ?? [], bundleId: row.bundleId ?? null, errorCode: row.errorCode ?? null,
    expiresAt: new Date(row.expiresAt).toISOString() }
}

// This check is shared by every repository launch entry point, not just the integration API. A signed attempt never
// expires on a timer: any packet could have escaped a relay and landed independently.
export async function assertNoActiveLaunchBundle(db, githubRepoId) {
  const { rows } = await db.query(`select id from launch_bundle_attempts where github_repo_id=$1 and
    (state in ('signed','submitting','acknowledged','unknown','partial','finalized') or (state='prepared' and expires_at>now())) limit 1`, [String(githubRepoId)])
  if (rows.length) throw bundleError('LAUNCH_BUNDLE_IN_PROGRESS', 409)
}

// An unsigned review cannot escape: provider signatures were never issued. Its immutable idempotency receipt stays,
// while the sealed mint and exact prepared reservation can be released. Signed artifacts are intentionally excluded.
export async function expireUnsignedLaunchBundles(pool) {
  const {rows:[result]}=await pool.query(`with expired as (
    update launch_bundle_attempts set state='expired',mint_secret=null,updated_at=now()
      where state='prepared' and signed_transactions is null and expires_at<=now() returning market_id,mint
    ), released as (
    update markets m set status='failed' from expired e where m.id=e.market_id and m.mint=e.mint and m.status='prepared' returning m.id
    ) select (select count(*) from expired)::int as expired,(select count(*) from released)::int as released`)
  return result
}

export function createLaunchBundleStore({ pool, key }) {
  async function lock(scope, callback) {
    const client = await pool.connect()
    try {
      await client.query('select pg_advisory_lock(hashtextextended($1,0))', [scope])
      try { return await callback(client) }
      finally { await client.query('select pg_advisory_unlock(hashtextextended($1,0))', [scope]) }
    } finally { client.release() }
  }
  const read = async (clientId, attemptId, db = pool) => {
    const { rows } = await db.query(`select ${COLUMNS} from launch_bundle_attempts where id=$1 and client_id=$2`, [attemptId, clientId])
    return rows[0] ?? null
  }
  return {
    withRequestLock: (clientId, idempotencyKey, fn) => lock(`launch-bundle-request:${clientId}:${idempotencyKey}`, fn),
    withAttemptLock: (attemptId, fn) => lock(`launch-bundle-attempt:${attemptId}`, fn),
    async withRepositoryLock(githubRepoId, fn) {
      const client = await pool.connect()
      try {
        await client.query('select pg_advisory_lock($1::bigint)', [String(githubRepoId)])
        try { return await fn(client) }
        finally { await client.query('select pg_advisory_unlock($1::bigint)', [String(githubRepoId)]) }
      } finally { client.release() }
    },
    read,
    expireUnsigned:()=>expireUnsignedLaunchBundles(pool),
    async findRequest(clientId, idempotencyKey) {
      const { rows } = await pool.query(`select ${COLUMNS} from launch_bundle_attempts where client_id=$1 and idempotency_key=$2`, [clientId, idempotencyKey])
      return rows[0] ?? null
    },
    async create({ attemptId, clientId, idempotencyKey, request, requestDigest, market, manifest, transactions, mintSecretKey }) {
      const manifestJSON = canonicalBundleJson(manifest)
      const manifestDigest = createHash('sha256').update(manifestJSON).digest('hex')
      const secret = sealMintSecret(key, { id: attemptId, mint: market.mint }, mintSecretKey)
      await pool.query(`insert into launch_bundle_attempts
        (id,client_id,idempotency_key,request_digest,request,market_id,github_repo_id,mint,state,manifest,manifest_json,manifest_digest,transactions,mint_secret,expires_at)
        values($1,$2,$3,$4,$5,$6,$7,$8,'prepared',$9,$10,$11,$12,$13,$14)`,
      [attemptId,clientId,idempotencyKey,requestDigest,JSON.stringify(request),market.id,String(market.githubRepoId),market.mint,
        JSON.stringify(manifest),manifestJSON,manifestDigest,JSON.stringify(transactions),secret,manifest.expiresAt])
      return read(clientId, attemptId)
    },
    openSecret: row => openMintSecret(key, { id: row.attemptId, mint: row.mint }, row.mintSecret),
    // Caller holds this attempt's lock and canonical repository lock. Signed bytes and the canonical launch signature
    // become durable atomically, before even setting the relay dispatch marker.
    async commitSigned(row, { signedTransactions, signatures, submitDigest }, db) {
      await db.query('begin')
      try {
        const attempt = await db.query(`update launch_bundle_attempts set state='signed',signed_transactions=$2,signatures=$3,
          submit_digest=$4,mint_secret=null,updated_at=now() where id=$1 and state='prepared' and expires_at>now()`,
        [row.attemptId,JSON.stringify(signedTransactions),JSON.stringify(signatures),submitDigest])
        if (attempt.rowCount !== 1) throw bundleError('LAUNCH_BUNDLE_EXPIRED', 409)
        const market = await db.query(`update markets set status='submitted',launch_signature=$3
          where id=$1 and mint=$2 and status='prepared'`, [row.marketId,row.mint,signatures[0]])
        if (market.rowCount !== 1) throw bundleError('LAUNCH_BUNDLE_RESERVATION_CHANGED', 409)
        await db.query('commit')
      } catch (error) { await db.query('rollback'); throw error }
      return read(row.clientId, row.attemptId, db)
    },
    async markDispatch(row) {
      const result = await pool.query(`update launch_bundle_attempts set state='submitting',dispatch_started_at=now(),updated_at=now()
        where id=$1 and state='signed' and dispatch_started_at is null`, [row.attemptId])
      if (result.rowCount !== 1) throw bundleError('LAUNCH_BUNDLE_ALREADY_DISPATCHED', 409)
    },
    async outcome(row, { state, bundleId = null, errorCode = null }) {
      if (!['acknowledged','unknown','partial','finalized'].includes(state)) throw bundleError('LAUNCH_BUNDLE_STATE_INVALID')
      await pool.query(`update launch_bundle_attempts set state=$2,bundle_id=coalesce($3,bundle_id),error_code=$4,updated_at=now()
        where id=$1 and signed_transactions is not null and state<>'finalized'`, [row.attemptId,state,bundleId,errorCode])
      return read(row.clientId, row.attemptId)
    },
    async cancel(row) {
      await pool.query(`with cancelled as (update launch_bundle_attempts set state='cancelled',mint_secret=null,updated_at=now()
        where id=$1 and state='prepared' and signed_transactions is null returning market_id,mint)
        update markets m set status='failed' from cancelled c where m.id=c.market_id and m.mint=c.mint and m.status='prepared'`, [row.attemptId])
      return read(row.clientId,row.attemptId)
    },
    async expire(row) {
      await pool.query(`with expired as (update launch_bundle_attempts set state='expired',mint_secret=null,updated_at=now()
        where id=$1 and state='prepared' and expires_at<=now() returning market_id,mint)
        update markets m set status='failed' from expired e where m.id=e.market_id and m.mint=e.mint and m.status='prepared'`, [row.attemptId])
      return read(row.clientId, row.attemptId)
    },
  }
}
