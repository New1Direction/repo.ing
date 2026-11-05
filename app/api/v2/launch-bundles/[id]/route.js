import { launchBundleApi } from '../../../../lib/launch-bundle-api.mjs'
export const runtime='nodejs'
export const GET=async(request,{params})=>launchBundleApi(request,{action:'get',attemptId:(await params).id})
