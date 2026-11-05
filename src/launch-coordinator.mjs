import { assertNoActiveLaunchBundle } from './launch-bundle-store.mjs'
import { drizzle } from 'drizzle-orm/node-postgres'
import { assertWalletAllowed } from './blocked-wallets.mjs'
import { and, eq, inArray } from 'drizzle-orm'
import { PublicKey } from '@solana/web3.js'
import { bundles, markets, repositories } from './db/schema.mjs'
import { readRepositoryStars, resolvePublicRepository } from './github.mjs'
import { DefinitiveLaunchError } from './meteora-launch.mjs'
import { DISCOVERY_VERSION } from './discovery-rewards.mjs'
import { marketSource } from './market-identity.mjs'
import { SOL_QUOTE, quoteStamp } from './quote-assets.mjs'
import { RULES } from './early-access-hook.mjs'
import { EarlyAccessError } from './early-access.mjs'
import { hasStarUnlocks } from './early-access-rules.mjs'
import { validateTokenImage } from './token-image.mjs'
import { SYMBOL_SENT_STATUSES, TICKER_MESSAGE, assertSymbolFree, validTicker, withSymbolLock } from './launch-symbols.mjs'
import { assertScheduleAllows } from './launch-schedules.mjs'

// Named explicitly, like DefinitiveLaunchError: the production build renames classes.
export class IncompleteLaunchError extends Error {
  constructor(message) { super(message); this.name = 'IncompleteLaunchError' }
}

export const BUNDLE_IN_PROGRESS = 'This repository has a Bundle raise in progress. Its market launches when the raise fills; if the raise fails, it can be launched again.'
// A bundle that may still launch this repository's one market (docs/BUNDLE_LAUNCH.md): no other launch may take it meanwhile.
const LIVE_BUNDLE_STATUSES = ['opening', 'raising', 'launching']

export async function waitForLaunchEvidence(inspect, market, attempts = 120, retryMs = 250) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { if (await inspect(market)) return true }
    catch { /* Finalized RPC evidence can lag the confirmed submission. */ }
    if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, retryMs))
  }
  return false
}

// The builder allocation and verification bonus stamps a NEW reservation carries. A Hugging Face model market carries the
// builder allocation like a repository (its verified Hugging Face owner claims it after graduation, src/builder-allocation.mjs)
// but never the verification bonus, whatever the environment enables (backed by the markets_hf_no_bonus check, migration 0052).
export function rewardStamps(githubRepoId, { builderAllocationEnabled, verificationBonusLamports, quote = SOL_QUOTE }) {
  // A stock-paired market (docs/STOCK_QUOTES.md) carries none of the SOL-denominated rewards: its launcher earns the
  // launcher-side fee instead, and the builder allocation's claim path is SOL-only.
  if (quote.type !== 'SOL') return { builderAllocationVersion: null, verificationBonusLamports: null }
  const builderAllocationVersion = builderAllocationEnabled ? 1 : null
  if (marketSource(githubRepoId) !== 'github') return { builderAllocationVersion, verificationBonusLamports: null }
  return { builderAllocationVersion, verificationBonusLamports }
}

// The refusal when GitHub gives no star count for a star unlock launch (starsAtLaunch below).
export const STARS_UNREADABLE = 'GitHub did not give this repository\'s star count. Try again, or launch without star unlocks.'

// pendingReview(market) → true while a persisted launch review (src/launch-sessions.mjs) still owns a 'prepared'
// market; a second prepare is then refused instead of replacing the mint the first wallet is reviewing.
// verificationBonusLamports (bigint, from VERIFICATION_BONUS_LAMPORTS) is stamped on each NEW reservation, like
// discovery_version; confirmed markets are returned unchanged, so nothing is ever enrolled retroactively.
// source: where a launch request's market comes from — { kind, resolve(input) → repo, persist(db, repo) under the market
// lock }. Omitted, it is a public GitHub repository by URL, exactly as before; Hugging Face model markets pass
// hfLaunchSource (src/hf-launch.mjs). Either way the resolved id must belong to that source.
// quote: SOL (default) or the resolved stock asset this launch pairs with; it is stamped on the reservation (quoteStamp), and the
// launcher must have been built for it.
// earlyAccess: null (default), or contributor early access (docs/EARLY_ACCESS.md) as { windowSeconds, snapshot({ repo, wallet })
// → { contributors, linkedWallets, keepLauncher } }. The launcher must then be the early access launcher
// (src/early-access-launch.mjs); the window end and hook program it prepared are stamped on the market with status 'prepared'.
// bundle: null (default), or a Bundle launch (docs/BUNDLE_LAUNCH.md) as { id }: the launcher must be the bundle launcher
// (src/bundle-launcher.mjs), the reservation is stamped with the bundle id, and it carries no discovery reward and no verification
// bonus (the partner fees go to the bundle's backers; owner decision 2026-10-06).
// refuseTakenSymbols: refuse a ticker another market already uses (src/launch-symbols.mjs), at review time and again just before
// the launch is sent. The launch API (app/api/launch/route.js) turns it on for every launch it reviews and submits. A bundle's
// own launch is never refused for it: its ticker was checked when the raise opened (app/lib/bundle-api.mjs) and held since, and
// refusing it now would strand a filled raise.
export function createLaunchCoordinator({ pool, launcher, fetchImpl = fetch,
  evidenceAttempts = 120, evidenceRetryMs = 250, discoveryEnabled = false, builderAllocationEnabled = false, pendingReview = null,
  verificationBonusLamports = null, source = null, quote = SOL_QUOTE, earlyAccess = null, bundle = null, refuseTakenSymbols = false, validateImage = validateTokenImage }) {
  if (verificationBonusLamports !== null && (typeof verificationBonusLamports !== 'bigint' || verificationBonusLamports <= 0n)) {
    throw new Error('Verification bonus stamp must be positive bigint lamports')
  }
  if (earlyAccess && (quote.type !== 'SOL' || source || typeof earlyAccess.snapshot !== 'function')) {
    throw new Error('Early access launches are GitHub repositories paired with SOL, with a contributor snapshot')
  }
  if (bundle && (quote.type !== 'SOL' || source || earlyAccess || !/^[1-9]\d{0,17}$/.test(String(bundle.id)))) {
    throw new Error('Bundle launches are GitHub repositories paired with SOL, without early access, with their bundle id')
  }
  async function withRepoLock(id, callback) {
    const client = await pool.connect()
    try {
      await client.query('select pg_advisory_lock($1::bigint)', [id.toString()])
      try { return await callback(drizzle(client)) }
      finally { await client.query('select pg_advisory_unlock($1::bigint)', [id.toString()]) }
    } finally { client.release() }
  }
  const findMarket = async (db, id) => (await db.select().from(markets).where(eq(markets.githubRepoId, id)).limit(1))[0]
  const saveRepo = async (db, repo) => {
    await db.insert(repositories).values(repo).onConflictDoUpdate({
      target: repositories.githubRepoId,
      set: { ...repo, syncedAt: new Date() },
    })
  }
  const symbolsChecked = refuseTakenSymbols && !bundle
  const kind = source?.kind ?? 'github'
  const persist = source?.persist ?? saveRepo
  const resolve = async input => {
    const repo = await (source ? source.resolve(input) : resolvePublicRepository(input, fetchImpl))
    if (marketSource(repo.githubRepoId) !== kind) throw new Error(`Resolved market is not a ${kind} market`)
    return repo
  }
  const markFailed = (db, market) => db.update(markets).set({ status: 'failed' }).where(eq(markets.id, market.id))

  async function checkRequest({ repositoryUrl, tokenName, tokenSymbol, tokenImage, launcherWallet, signTransaction, requireSigner }) {
    if (!tokenName || tokenName.length > 32 || !tokenSymbol || tokenSymbol.length > 10) {
      throw new Error('Token name (1–32) and symbol (1–10) are required')
    }
    if (!validTicker(tokenSymbol)) throw new Error(TICKER_MESSAGE)
    const image = tokenImage === null ? null : await validateImage(tokenImage)
    if (requireSigner && typeof signTransaction !== 'function') throw new Error('Launcher signTransaction callback required')
    const wallet = new PublicKey(launcherWallet).toBase58()
    if (wallet === launcher.creatorWallet) throw new Error('Launcher wallet cannot be the platform creator authority')
    assertWalletAllowed(wallet)
    const repo = await resolve(repositoryUrl)
    return { image, wallet, repo }
  }

  // Under the repository lock: { existing } for a launched (or recovered) market, otherwise the freshly reserved row.
  async function reserve(db, repo, { wallet, tokenName, tokenSymbol, image, initialBuyLamports = '0' }) {
    await persist(db, repo)
    let market = await findMarket(db, repo.githubRepoId)
    if (market?.status === 'confirmed') return { existing: market }
    if (market && ['submitted', 'ambiguous'].includes(market.status)) {
      if (market.launchSignature && await launcher.inspect(market)) {
        ;[market] = await db.update(markets).set({ status: 'confirmed' }).where(eq(markets.id, market.id)).returning()
        return { existing: market }
      }
      // The worker releases an attempt proven never to land (src/launch-expiry.mjs) about two minutes after its review.
      throw new IncompleteLaunchError(`This repository has an incomplete launch (${market.status}) that is still being checked on Solana. If its transaction did not land, you can launch again in about two minutes.`)
    }
    await assertNoActiveLaunchBundle(db.$client, repo.githubRepoId)
    // Every launch path (site, CLI, agents) comes through here: a live bundle keeps the repository for its own launch.
    if (!bundle) {
      const [live] = await db.select({ id: bundles.bundleId }).from(bundles)
        .where(and(eq(bundles.githubRepoId, repo.githubRepoId), inArray(bundles.status, LIVE_BUNDLE_STATUSES))).limit(1)
      if (live) throw new Error(BUNDLE_IN_PROGRESS)
    }
    // A scheduled launch (src/launch-schedules.mjs): nobody launches before the announced time, and during its window only the
    // announced wallet, with at most the announced initial buy, and never as a Group launch.
    await assertScheduleAllows(db.$client, repo.githubRepoId, { wallet, initialBuyLamports, bundle: Boolean(bundle), earlyAccess: Boolean(earlyAccess) })
    if (market?.status === 'prepared' && pendingReview && await pendingReview(market)) {
      throw new Error('This repository already has a launch awaiting wallet approval. Try again in a couple of minutes.')
    }
    // Before anything is reserved or prepared, so the builder sees it before signing. db.$client: this lock's connection.
    if (symbolsChecked) await assertSymbolFree(db.$client, { symbol: tokenSymbol, githubRepoId: repo.githubRepoId })
    const values = {
      githubRepoId: repo.githubRepoId, status: 'reserved', mint: null, pool: null,
      launcherWallet: wallet, creatorWallet: launcher.creatorWallet,
      tokenName, tokenSymbol, tokenImage: image, launchSignature: null,
      blockhash: null, lastValidBlockHeight: null,
      discoveryVersion: discoveryEnabled && quote.type === 'SOL' && !bundle ? DISCOVERY_VERSION : null, launchBlockTime: null,
      ...rewardStamps(repo.githubRepoId, { builderAllocationEnabled, verificationBonusLamports: bundle ? null : verificationBonusLamports, quote }),
      bundleId: bundle ? BigInt(bundle.id) : null,
      ...quoteStamp(quote),
      // A reused reservation never keeps an earlier attempt's early access stamp; an early access launch sets it at prepare.
      earlyAccessEnd: null, transferHookProgram: null, hookRules: null,
    }
    if (market) {
      ;[market] = await db.update(markets).set(values).where(eq(markets.id, market.id)).returning()
    } else {
      ;[market] = await db.insert(markets).values(values).returning()
    }
    return { market }
  }

  // Under the repository lock: reserved → prepared. Any failure releases the reservation as 'failed'.
  async function prepareReserved(db, market, { repo, wallet, tokenName, tokenSymbol, initialBuyLamports, launchGuard }) {
    try {
      // Early access: the repository's contributor snapshot first (GitHub), then the launch with its window.
      const snapshot = earlyAccess ? await earlyAccess.snapshot({ repo, wallet }) : null
      // rules: the hook's options (src/early-access-rules.mjs); starsAtLaunch: with star unlocks, the repository's star count read
      // again here by its id, exactly as GitHub gives it (a missing count is refused, never taken as 0: the first report would then
      // give a bonus at once).
      const rules = earlyAccess?.rules ?? RULES.EARLY_ACCESS
      const starsAtLaunch = snapshot && hasStarUnlocks(rules) ? await readRepositoryStars(String(repo.githubRepoId), fetchImpl) : repo.stars
      if (snapshot && hasStarUnlocks(rules) && starsAtLaunch === null) throw new EarlyAccessError(STARS_UNREADABLE)
      let prepared = await launcher.prepare({ launcherWallet: wallet, tokenName, tokenSymbol, initialBuyLamports,
        ...snapshot ? { earlyAccess: { windowSeconds: earlyAccess.windowSeconds, repoId: String(repo.githubRepoId), keepLauncher: snapshot.keepLauncher,
          rules, starsAtLaunch } } : {},
        ...bundle ? { bundle: { id: String(bundle.id) } } : {} })
      if (Boolean(snapshot) !== Boolean(prepared.earlyAccess)) throw new Error('Launcher does not match the early access choice')
      if (Boolean(bundle) !== Boolean(prepared.bundle) || (bundle && prepared.bundle.id !== String(bundle.id))) throw new Error('Launcher does not match the bundle')
      ;[market] = await db.update(markets).set({
        status: 'prepared', mint: prepared.mint, pool: prepared.pool,
        blockhash: prepared.blockhash, lastValidBlockHeight: prepared.lastValidBlockHeight,
        ...snapshot ? { earlyAccessEnd: new Date(prepared.earlyAccess.end * 1000), transferHookProgram: prepared.earlyAccess.hookProgram,
          hookRules: prepared.earlyAccess.rules } : {},
      }).where(eq(markets.id, market.id)).returning()
      if (snapshot) prepared = { ...prepared, earlyAccess: { ...prepared.earlyAccess, contributors: snapshot.contributors, linkedWallets: snapshot.linkedWallets } }
      if (launchGuard) await launchGuard({ repo, market, stage: 'prepare' })
      return { market, prepared }
    } catch (error) {
      await markFailed(db, market)
      throw error
    }
  }

  // Under the repository lock with the market 'prepared': wallet signature → co-sign → submit → chain evidence.
  async function finish(db, market, prepared, { repo, signTransaction, launchGuard }) {
    try {
      const signed = await prepared.sign(signTransaction)
      if (launchGuard) await launchGuard({ repo, market, stage: 'submit' })
      const markSubmitted = async () => (await db.update(markets).set({ status: 'submitted', launchSignature: signed.signature })
        .where(eq(markets.id, market.id)).returning())[0]
      // The ticker is checked again under its own lock until this launch counts as sent: of two reviews racing for one ticker
      // (different repositories, different repository locks), only the first one sent goes out.
      market = symbolsChecked ? await withSymbolLock(db.$client, market.tokenSymbol, async () => {
        await assertSymbolFree(db.$client, { symbol: market.tokenSymbol, githubRepoId: market.githubRepoId, statuses: SYMBOL_SENT_STATUSES })
        return markSubmitted()
      }) : await markSubmitted()
      try {
        await launcher.submit({ ...signed, blockhash: prepared.blockhash, lastValidBlockHeight: prepared.lastValidBlockHeight })
      } catch (error) {
        if (error instanceof DefinitiveLaunchError) {
          await db.update(markets).set({ status: 'failed' }).where(eq(markets.id, market.id))
        } else {
          await db.update(markets).set({ status: 'ambiguous' }).where(eq(markets.id, market.id))
        }
        throw error
      }
      if (!await waitForLaunchEvidence(launcher.inspect, market, evidenceAttempts, evidenceRetryMs)) {
        await db.update(markets).set({ status: 'ambiguous' }).where(eq(markets.id, market.id))
        throw new IncompleteLaunchError('Transaction submitted; pool evidence is still pending. Do not retry this launch.')
      }
      ;[market] = await db.update(markets).set({ status: 'confirmed' }).where(eq(markets.id, market.id)).returning()
      return market
    } catch (error) {
      if (market.status === 'prepared') await markFailed(db, market)
      throw error
    }
  }

  return {
    resolveRepository: (url) => resolve(url),
    async checkExistingLaunch(url) {
      const repo = await resolve(url)
      return withRepoLock(repo.githubRepoId, async db => {
        await persist(db, repo)
        const market = await findMarket(db, repo.githubRepoId)
        return market?.status === 'confirmed' ? market : null
      })
    },
    // One call in one process: the repository lock is held from reservation through the wallet signature to the result.
    async launch({ repositoryUrl, tokenName, tokenSymbol, tokenImage = null, launcherWallet, initialBuyLamports = '0', signTransaction, launchGuard }) {
      const { image, wallet, repo } = await checkRequest({ repositoryUrl, tokenName, tokenSymbol, tokenImage, launcherWallet, signTransaction, requireSigner: true })
      return withRepoLock(repo.githubRepoId, async db => {
        const reserved = await reserve(db, repo, { wallet, tokenName, tokenSymbol, image, initialBuyLamports })
        if (reserved.existing) return reserved.existing
        const { market, prepared } = await prepareReserved(db, reserved.market, { repo, wallet, tokenName, tokenSymbol, initialBuyLamports, launchGuard })
        return finish(db, market, prepared, { repo, signTransaction, launchGuard })
      })
    },
    // Two requests, possibly on different replicas. prepareLaunch reserves and prepares under the repository lock and
    // runs onPrepared (which persists the review) before releasing it; { market } alone means nothing needs signing.
    async prepareLaunch({ repositoryUrl, tokenName, tokenSymbol, tokenImage = null, launcherWallet, initialBuyLamports = '0', launchGuard, onPrepared }) {
      const { image, wallet, repo } = await checkRequest({ repositoryUrl, tokenName, tokenSymbol, tokenImage, launcherWallet, requireSigner: false })
      return withRepoLock(repo.githubRepoId, async db => {
        const reserved = await reserve(db, repo, { wallet, tokenName, tokenSymbol, image, initialBuyLamports })
        if (reserved.existing) return { market: reserved.existing, repo }
        const { market, prepared } = await prepareReserved(db, reserved.market, { repo, wallet, tokenName, tokenSymbol, initialBuyLamports, launchGuard })
        try { if (onPrepared) await onPrepared({ market, prepared, repo }) }
        catch (error) { await markFailed(db, market); throw error }
        return { market, prepared, repo }
      })
    },
    // `prepared` is restored from the persisted review (launcher.restore). The market must still be the one reviewed.
    async submitPrepared({ marketId, githubRepoId, mint, repo, prepared, signTransaction, launchGuard }) {
      if (typeof signTransaction !== 'function') throw new Error('Launcher signTransaction callback required')
      return withRepoLock(BigInt(githubRepoId), async db => {
        const market = (await db.select().from(markets).where(eq(markets.id, marketId)).limit(1))[0]
        if (!market || market.status !== 'prepared' || market.mint !== mint || market.githubRepoId !== BigInt(githubRepoId)) {
          throw new Error('Prepared launch expired; reload before trying again')
        }
        return finish(db, market, prepared, { repo, signTransaction, launchGuard })
      })
    },
  }
}
