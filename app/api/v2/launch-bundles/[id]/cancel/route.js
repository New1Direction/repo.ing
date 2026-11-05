import { launchBundleApi } from '../../../../../lib/launch-bundle-api.mjs'
export const runtime='nodejs'
export const POST=async(request,{params})=>launchBundleApi(request,{action:'cancel',attemptId:(await params).id})
