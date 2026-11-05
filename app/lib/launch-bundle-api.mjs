import { createLaunchBundleApi, createJitoBundleRelay, readJitoTipRecipient } from '../../src/launch-bundle-api.mjs'
import { createLaunchBundleStore, bundleSecretKey, bundleError } from '../../src/launch-bundle-store.mjs'
import { createLaunchBundleService, createCanonicalBundlePreparation, createBundleRefresh, createBundleReconciler } from '../../src/launch-bundle-service.mjs'
import { createLaunchBundleBuilder, validateAndCosign } from '../../src/launch-bundle-builder.mjs'
import { createLaunchIndexer } from '../../src/launch-indexer.mjs'
import { createLaunchEvidenceVerifier } from '../../src/launch-evidence.mjs'
import { verificationBonusLamports } from '../../src/verification-bonus.mjs'
import { database, chain, configAddress, creatorSigner, discoveryRewardsEnabled, builderAllocationEnabled } from './server.mjs'
import { publicOrigin } from './origin.mjs'

export const launchBundleApi=createLaunchBundleApi({createService:request=>{
  const pool=database(),config=configAddress(),creator=creatorSigner()
  if(!pool||!config||!creator||!process.env.APP_ORIGIN) throw bundleError('LAUNCH_BUNDLES_UNAVAILABLE',503)
  const connection=chain(),metadataOrigin=publicOrigin(request.url)
  const store=createLaunchBundleStore({pool,key:bundleSecretKey(creator.secretKey)})
  const builder={prepare:async args=>createLaunchBundleBuilder({connection,config,creator,metadataOrigin,
    tipRecipient:await readJitoTipRecipient()}).prepare(args)}
  const indexer=createLaunchIndexer({pool,verify:createLaunchEvidenceVerifier({connection,config})})
  return createLaunchBundleService({store,creator,validateAndCosign,
    prepareAttempt:createCanonicalBundlePreparation({pool,builder,connection,config,creator,metadataOrigin,
      discoveryEnabled:discoveryRewardsEnabled(),builderAllocationEnabled:builderAllocationEnabled(),verificationBonusLamports:verificationBonusLamports()}),
    refresh:createBundleRefresh({connection,pool,creator,config}),relay:createJitoBundleRelay({authToken:process.env.JITO_AUTH_UUID??null}),
    reconcile:createBundleReconciler({connection,indexer})})
}})
