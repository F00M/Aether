// Lets a route handler use the routing engine the pages use. Import it before anything from the engine:
// the RPC client picks its endpoints when it is first loaded.
//
// Server-only: it hands the engine the keyed endpoints.
import { setServerSource } from '../swap/serverSource'
import { corePairsPayload, poolFeedPayload, poolStatesPayload } from './pool-snapshot'
import { serverRpcUrls } from './rpc-upstreams'

const SNAPSHOT = {
  '/api/pool-snapshot/feed': poolFeedPayload,
  '/api/pool-snapshot/states': async () => (await poolStatesPayload()).payload,
  '/api/pool-snapshot/core': corePairsPayload,
}

setServerSource({
  rpcUrls: serverRpcUrls(process.env),
  snapshot: async path => (await SNAPSHOT[path.split('?')[0]]?.()) ?? null,
})
