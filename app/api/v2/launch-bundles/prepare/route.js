import { launchBundleApi } from '../../../../lib/launch-bundle-api.mjs'
export const runtime='nodejs'
export const POST=request=>launchBundleApi(request,{action:'prepare'})
