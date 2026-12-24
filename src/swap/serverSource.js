// What the engine reads from when it runs on the server (see lib/server-engine.js): the RPC endpoints
// themselves and the pool snapshot in memory. A page reaches both through /api, and leaves this empty.

/** @type {{ rpcUrls: string[], snapshot: (path: string) => Promise<any> } | null} */
let source = null

export const setServerSource = value => { source = value }
export const serverSource = () => source
