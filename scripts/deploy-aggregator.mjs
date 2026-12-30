#!/usr/bin/env node
// Deploys the Aether aggregator to Sepolia as an EIP-2535 diamond (contracts/src/diamond), the
// same pattern as the LI.FI Diamond: one permanent address, logic in facets that are replaced
// with diamondCut. CONFIG below (routers, router whitelist, fee, token list) is applied in the same
// transaction that wires the facets.
//
//   npm run deploy:aggregator                                  deploy the diamond (all facets)
//   npm run deploy:aggregator -- --dry-run                     plan + simulated deploys, no key
//   npm run deploy:aggregator -- --upgrade <Facet>             deploy a new version of one facet and
//                                [--diamond <address>]         cut it in (same address, no re-approvals)
//                                [--facet-address <address>]    reuse a facet already deployed
//   npm run deploy:aggregator -- --deploy-lock                 deploy AetherLock, which holds the AETHER
//                                                              locked for a lower fee; it has no owner and
//                                                              outlives the diamond, so once is enough
//   npm run deploy:aggregator -- --deploy <Contract>           deploy AetherUSD, AetherCumulus (staking),
//                                                              AetherNimbus (dividends) or AetherCirrus
//                                                              (shares the swap fee with the dividends),
//                                                              in that order, at the address the app
//                                                              already names. Then, for staking that can
//                                                              be upgraded: AetherStratus (its code),
//                                                              AetherZephyr (says which code is live) and
//                                                              AetherStratusLP (the program for the tokens
//                                                              of the pool aUSD/AETHER). And to keep aUSD at
//                                                              one USDC in the pools: AetherLenticular (its
//                                                              code), AetherLenticularZephyr (says which code
//                                                              is live) and AetherLenticularProxy
//   npm run deploy:aggregator -- --propose-upgrade             deploy the AetherStratus of this repo and name
//                                [AetherLenticular]            it as the next code of every program. Refused
//                                                              if it would read the stored stakes wrongly.
//                                                              Named here, AetherLenticular is upgraded, and
//                                                              so for the next two
//   npm run deploy:aggregator -- --finish-upgrade              switch to it, once the delay is over
//   npm run deploy:aggregator -- --cancel-upgrade              or drop it
//   npm run deploy:aggregator -- --open-pool <aUSD>            make the first deposit in the Uniswap V2
//                                --with <AETHER>               pool aUSD/AETHER, which sets its price;
//                                                              aUSD the wallet lacks is minted from USDC
//   npm run deploy:aggregator -- --fund-staking <AETHER>       pay a reward budget into AetherCumulus, for
//                                                              good: only stakers can take it out again
//   npm run deploy:aggregator -- --fund-lp-staking <AETHER>    the same for AetherStratusLP
//   npm run deploy:aggregator -- --keeper <address>            let this address swap the dividends' half of
//                                                              the fees to aUSD (see lib/dividend-keeper.ts)
//   npm run deploy:aggregator -- --fund-keeper <ETH>           send that address ETH for its gas
//   npm run deploy:aggregator -- --configure <address>         apply any missing configuration; with
//                                                              AetherCirrus deployed, that includes
//                                                              sending it the swap fee
//   npm run deploy:aggregator -- --verify-etherscan            verify the recorded deployment on Etherscan
//   npm run deploy:aggregator -- --verify-blockscout           the same on Blockscout
//                                [--again]                     send the sources even if already verified,
//                                                              which turns a partial match into an exact one
//   ... --rpc <url> --no-verify --record <file>                e.g. against a local anvil fork, keeping
//                                                              its addresses out of the real record
//
// The owner key is read from DEPLOYER_PRIVATE_KEY — set in the environment or in .env.deploy (see
// .env.deploy.example; Next.js never loads that file, so the key can't reach the app) — otherwise
// from a hidden terminal prompt. It is never printed or written anywhere.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import {
  concat,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  formatEther,
  getAddress,
  getContractAddress,
  http,
  isAddress,
  pad,
  parseAbi,
  parseEther,
  parseUnits,
  formatUnits,
  zeroAddress,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEPLOY_ENV = resolve(ROOT, '.env.deploy')
const CONTRACTS_DIR = resolve(ROOT, 'contracts')
const PUBLIC_RPC = 'https://ethereum-sepolia-rpc.publicnode.com'

// Where the sources are published. Both take the exact multi-file sources from forge, and both want
// a free API key (environment or .env.deploy).
const EXPLORERS = {
  etherscan: {
    label: 'Etherscan',
    keyName: 'ETHERSCAN_API_KEY',
    keyPage: 'etherscan.io/myapikey',
    args: [],
    contractPage: address => `https://sepolia.etherscan.io/verifyContract?a=${address}`,
  },
  blockscout: {
    label: 'Blockscout',
    keyName: 'BLOCKSCOUT_API_KEY',
    keyPage: 'dev.blockscout.com',
    args: ['--verifier', 'blockscout', '--verifier-url', `https://api.blockscout.com/v2/api?chain_id=${sepolia.id}`],
    contractPage: address => `https://eth-sepolia.blockscout.com/address/${address}/contract-verification`,
  },
}

// Facets cut into the diamond, in order. DiamondCutFacet goes in through the diamond's constructor.
const FACETS = [
  'DiamondLoupeFacet',
  'OwnershipFacet',
  'DexManagerFacet',
  'EmergencyPauseFacet',
  'ConfigFacet',
  'FeeDiscountFacet',
  'WithdrawFacet',
  'AetherSwapFacet',
  'PoolCallbackFacet',
]
const SOURCES = {
  Aether: 'src/diamond/Aether.sol',
  AetherInit: 'src/diamond/init/AetherInit.sol',
  DiamondCutFacet: 'src/diamond/facets/DiamondCutFacet.sol',
  ...Object.fromEntries(FACETS.map(name => [name, `src/diamond/facets/${name}.sol`])),
  AetherLock: 'src/lock/AetherLock.sol',
  AetherUSD: 'src/usd/AetherUSD.sol',
  AetherCumulus: 'src/stake/AetherCumulus.sol',
  AetherStratus: 'src/stake/AetherStratus.sol',
  AetherStratusProxy: 'src/upgrade/AetherStratusProxy.sol',
  AetherZephyr: 'src/upgrade/AetherZephyr.sol',
  AetherLenticular: 'src/peg/AetherLenticular.sol',
  AetherLenticularProxy: 'src/upgrade/AetherLenticularProxy.sol',
  AetherNimbus: 'src/dividends/AetherNimbus.sol',
  AetherCirrus: 'src/fees/AetherCirrus.sol',
}

const argv = process.argv.slice(2)
const flag = name => argv.includes(name)
const option = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const RECORD = option('--record') ? resolve(option('--record')) : resolve(CONTRACTS_DIR, 'deployments/sepolia.json')
const dryRun = flag('--dry-run')
const verify = !flag('--no-verify')

// foundryup installs forge in ~/.foundry/bin and only adds it to the shell profile it knows
// (e.g. Git Bash), so PowerShell/cmd — where npm scripts run on Windows — often can't find it.
function findForge() {
  const candidates = [
    process.env.FORGE_BIN,
    'forge',
    resolve(homedir(), '.foundry/bin/forge.exe'),
    resolve(homedir(), '.foundry/bin/forge'),
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' })
      return bin
    } catch {
      // try the next location
    }
  }
  return null
}

const FORGE = findForge()
if (FORGE) {
  try {
    execFileSync(FORGE, ['build'], { cwd: CONTRACTS_DIR, stdio: 'pipe' })
  } catch (error) {
    console.error(String(error.stdout ?? ''), String(error.stderr ?? ''))
    throw new Error('Compiling the contracts failed (forge build).')
  }
} else if (!existsSync(resolve(CONTRACTS_DIR, 'out/Aether.sol/Aether.json'))) {
  throw new Error('forge (Foundry) was not found and the contracts have never been compiled. Install Foundry or set FORGE_BIN.')
} else {
  console.log('  (forge was not found: using what was compiled before, and the sources will not be verified.)')
}

const artifactOf = name => JSON.parse(readFileSync(resolve(CONTRACTS_DIR, `out/${name}.sol/${name}.json`), 'utf8'))
const selectorsOf = name => Object.values(artifactOf(name).methodIdentifiers).map(selector => `0x${selector}`)

// Every facet's ABI behind the one diamond address (functions, events and errors, deduplicated).
const DIAMOND_ABI = [...new Map(['DiamondCutFacet', ...FACETS]
  .flatMap(name => artifactOf(name).abi)
  .map(item => [JSON.stringify(item), item])).values()]

const rpcUrl = option('--rpc') ?? PUBLIC_RPC
const rpcNote = rpcUrl === PUBLIC_RPC ? '' : ` (RPC: ${new URL(rpcUrl).host})`
// Reads go out as one multicall: sequential calls to the public RPC stalled tens of seconds behind
// its throttling.
const client = createPublicClient({
  chain: sepolia,
  batch: { multicall: true },
  transport: http(rpcUrl, { timeout: 60_000 }),
})

// What the diamond is configured with. Swaps go straight to the pools: the routers are only part of
// what AetherInit asks for, and `externalTargets` are the contracts that may send the diamond ETH.
// No token allowlist: every pool the engine finds stays routable.
const CONFIG = {
  weth: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
  v3Router: '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  universalRouter: '0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b',
  externalTargets: [
    '0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3', // Uniswap V2 router
    '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543', // Uniswap V4 PoolManager
  ],
  // 0.30% of every swap's output, paid in the output token (WETH when the swap pays out ETH).
  // The contract caps this at 100 (1%).
  // It goes to AetherCirrus once that is deployed, which pays `dividendBps` of it to those who lock
  // AETHER and passes the rest on to `treasury`. Until then the treasury gets all of it.
  feeBps: 30,
  treasury: '0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48',
  dividendBps: 5_000,
  feeShare: '0xFc7c9031b1a759E066959579d0e0bBaD2C9CD640',
  // The share of that fee waived for whoever sends the swap, by the AETHER they have locked. Set once
  // AetherLock is deployed; the contract caps a discount at 5000 (half the fee).
  aetherToken: '0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A',
  usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
  aetherLock: '0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0',
  // How long a budget lasts in AetherCumulus, in seconds. Part of its address, so it stays as deployed.
  stakingPeriod: 30 * 86_400,
  // Staking that can be upgraded. `stakingCode` is what AetherZephyr was deployed with and stays as it is
  // when newer code takes over. An upgrade waits `upgradeDelay` seconds, so that stakers can leave first:
  // short here to be tried out, days on a network where the stakes are worth something.
  stakingCode: '0x59a62c4b5724b6339D2fd53921fe11a99C887C61',
  upgradeDelay: 600,
  // The same for the contract that keeps aUSD at one USDC in the pools: the code it started with, and the
  // AetherZephyr of its own that says which code is live.
  pegCode: '0x41F7255EB1bA748355aE0D30E61A678162E56cC6',
  pegZephyr: '0xfC5FF15624406876AF006218d600E00C9cf3C785',
  // How long a budget lasts in its programs, in seconds: a year, the longest they take. What is paid a day
  // is the budget over this, so a short one hands out a large budget at once.
  programPeriod: 365 * 86_400,
  // How much of the pool's token one locked AETHER lets count double. This much of it is worth about one AETHER.
  lpBoost: 10n ** 12n,
  dividendPeriod: 3_600,
  // Over how long fees that came in are paid out: long enough that locking for a moment earns next to nothing.
  dividendSpread: 86_400,
  feeTiers: [
    { minLocked: parseEther('10000'), discountBps: 1000 },
    { minLocked: parseEther('100000'), discountBps: 3000 },
    { minLocked: parseEther('1000000'), discountBps: 5000 },
  ],
  strictTokenList: false,
  allowedTokens: [],
  paused: false,
}

// Contracts beside the diamond. Their addresses follow from their code and arguments (CREATE2), so the
// app, the swap facet and CONFIG name them before they exist. Nothing in them can be changed afterwards, except
// that every AetherStratus program, and AetherLenticular, runs the code an AetherZephyr names, which the
// diamond's owner can replace after a delay. The owner also sets the programs' boost, and the keeper that swaps the fees for AetherCirrus.
const CREATE2_FACTORY = '0x4e59b44847b379578588920cA78FbF26c0B4956C'
const NO_SALT = pad('0x00', { size: 32 })
const namedIn = (file, pattern) => {
  const address = pattern.exec(readFileSync(resolve(ROOT, file), 'utf8'))?.[1]
  if (!address) throw new Error(`${file} no longer has the address this script reads there: ${pattern}`)
  return getAddress(address)
}
const AUSD = namedIn('src/config/tokens.js', /AUSD = \{[^}]*address: '(0x[0-9a-fA-F]{40})'/)
const DIVIDENDS = namedIn('src/swap/aetherDividends.ts', /DIVIDENDS_ADDRESS = "(0x[0-9a-fA-F]{40})"/)
const DIAMOND = namedIn('src/swap/quoteConfig.js', /DEFAULT_AETHER_AGGREGATOR = '(0x[0-9a-fA-F]{40})'/)
const LP_TOKEN = namedIn('src/swap/aetherStaking.ts', /const LP_TOKEN = "(0x[0-9a-fA-F]{40})"/)
const ZEPHYR = namedIn('src/swap/aetherStaking.ts', /const ZEPHYR_ADDRESS = "(0x[0-9a-fA-F]{40})"/)
const openCall = (token, boost) => encodeFunctionData({ abi: artifactOf('AetherStratus').abi, functionName: 'open', args: [token, CONFIG.programPeriod, boost] })
// `contract` is what it is an instance of, where that is not its name here.
const FIXED = {
  AetherUSD: { args: [CONFIG.usdc], named: AUSD },
  AetherCumulus: { args: [AUSD, CONFIG.aetherToken, CONFIG.stakingPeriod], named: namedIn('src/swap/aetherStaking.ts', /const STAKING_ADDRESS = "(0x[0-9a-fA-F]{40})"/) },
  AetherStratus: { args: [DIAMOND, CONFIG.aetherToken, CONFIG.aetherLock], named: CONFIG.stakingCode },
  AetherZephyr: { args: [DIAMOND, CONFIG.stakingCode, CONFIG.upgradeDelay], named: ZEPHYR },
  AetherStratusLP: { contract: 'AetherStratusProxy', args: [ZEPHYR, openCall(LP_TOKEN, CONFIG.lpBoost)], named: namedIn('src/swap/aetherStaking.ts', /const LP_STAKING_ADDRESS = "(0x[0-9a-fA-F]{40})"/) },
  AetherLenticular: { args: [DIAMOND], named: getAddress(CONFIG.pegCode) },
  AetherLenticularZephyr: { contract: 'AetherZephyr', args: [DIAMOND, CONFIG.pegCode, CONFIG.upgradeDelay], named: getAddress(CONFIG.pegZephyr) },
  AetherLenticularProxy: { args: [CONFIG.pegZephyr], named: namedIn('src/lib/peg-keeper.ts', /PEG_ADDRESS = "(0x[0-9a-fA-F]{40})"/) },
  AetherNimbus: { args: [AUSD, CONFIG.aetherLock, CONFIG.dividendPeriod], named: DIVIDENDS },
  AetherCirrus: { args: [DIAMOND, DIVIDENDS, CONFIG.weth, CONFIG.treasury, CONFIG.dividendBps, CONFIG.dividendSpread], named: CONFIG.feeShare },
}
// Code that can be replaced: the AetherZephyr that names it, what it was deployed with and must keep, and
// where the record has the place of everything it stores.
const UPGRADABLE = {
  AetherStratus: { zephyr: 'AetherZephyr', keeps: ['aether', 'rewardToken', 'lock'], storage: 'stakingStorage' },
  AetherLenticular: { zephyr: 'AetherLenticularZephyr', keeps: ['aether'], storage: 'pegStorage' },
}
const contractOf = name => FIXED[name]?.contract ?? name
const constructorArgsOf = name => encodeAbiParameters(artifactOf(contractOf(name)).abi.find(item => item.type === 'constructor').inputs, FIXED[name].args)
const creationCodeOf = name => concat([artifactOf(contractOf(name)).bytecode.object, constructorArgsOf(name)])
const create2AddressOf = data => getContractAddress({ opcode: 'CREATE2', from: CREATE2_FACTORY, salt: NO_SALT, bytecode: data })
const TOKEN_ABI = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address, uint256) returns (bool)'])

// Control characters for the raw-mode prompt.
const CTRL_C = String.fromCharCode(3)
const BACKSPACE = String.fromCharCode(8)
const DELETE = String.fromCharCode(127)
const CR = String.fromCharCode(13)
const LF = String.fromCharCode(10)

// Node on Windows aborts when it is told to exit while a connection is still closing.
async function finish(code = 0) {
  await new Promise(done => setTimeout(done, 250))
  process.exit(code)
}

async function readHidden(prompt) {
  if (!process.stdin.isTTY) throw new Error('No interactive terminal: set DEPLOYER_PRIVATE_KEY in the environment.')
  process.stdout.write(prompt)
  const stdin = process.stdin
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  return new Promise(done => {
    let value = ''
    const onData = chunk => {
      for (const char of chunk) {
        if (char === CTRL_C) {
          stdin.setRawMode(false)
          process.stdout.write(LF)
          process.exit(130)
        }
        if (char === CR || char === LF) {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          process.stdout.write(LF)
          done(value.trim())
          return
        }
        if (char === DELETE || char === BACKSPACE) value = value.slice(0, -1)
        else value += char
      }
    }
    stdin.on('data', onData)
  })
}

async function confirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(question)
  rl.close()
  return answer.trim().toLowerCase()
}

// A secret from the environment, else from .env.deploy.
function deployEnv(name) {
  if (process.env[name]?.trim()) return process.env[name].trim()
  if (!existsSync(DEPLOY_ENV)) return ''
  for (const line of readFileSync(DEPLOY_ENV, 'utf8').split(LF)) {
    const [key, ...rest] = line.split('=')
    if (key.trim() !== name) continue
    const value = rest.join('=').trim().replace(/^['"]|['"]$/g, '').split('#')[0].trim()
    if (value) return value
  }
  return ''
}

async function signer(prompt) {
  const fromFile = deployEnv('DEPLOYER_PRIVATE_KEY')
  if (fromFile) console.log(`${LF}  Owner key read from ${process.env.DEPLOYER_PRIVATE_KEY ? 'the environment' : '.env.deploy'}.`)
  const key = fromFile || (await readHidden(prompt))
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`)
  return { account, wallet: createWalletClient({ account, chain: sepolia, transport: http(rpcUrl, { timeout: 60_000 }) }) }
}

// Nonces are counted here, not asked for per transaction: the public RPC is load balanced, and a
// node that hadn't seen the previous transaction yet handed out its nonce again — the next send
// came back "replacement transaction underpriced" (the PoolCallbackFacet cut, 2026-09-23).
let nextNonce = null
async function takeNonce(account) {
  if (nextNonce === null) {
    nextNonce = await client.getTransactionCount({ address: account.address, blockTag: 'pending' })
  }
  return nextNonce++
}

async function sendTracked(account, send) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(await takeNonce(account))
    } catch (error) {
      const text = String(error?.details ?? error?.shortMessage ?? error?.message ?? '')
      if (attempt >= 2 || !/nonce|underpriced|already known/i.test(text)) throw error
      console.log(`  (the RPC says the nonce is taken: reading it again and retrying)`)
      nextNonce = null
      await new Promise(done => setTimeout(done, 4_000))
    }
  }
}

async function deployContract(wallet, name, args = []) {
  const artifact = artifactOf(name)
  const data = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args })
  const hash = await sendTracked(wallet.account, nonce => wallet.sendTransaction({ data, nonce }))
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed: ${hash}`)
  console.log(`  ${name.padEnd(20)} ${receipt.contractAddress}  (gas ${receipt.gasUsed})`)
  return { address: getAddress(receipt.contractAddress), hash, gasUsed: receipt.gasUsed }
}

async function sendWrite(wallet, address, functionName, args, abi = DIAMOND_ABI) {
  const hash = await sendTracked(wallet.account, nonce =>
    wallet.writeContract({ address, abi, functionName, args, nonce }))
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`${functionName} failed: ${hash}`)
  return receipt
}

// An already-deployed facet (e.g. a cut that failed after the deploy went through) is reused with
// --facet-address, but only when its runtime bytecode is the one this repo builds.
async function facetForUpgrade(wallet, name) {
  const given = option('--facet-address')
  if (!given) return deployContract(wallet, name)
  const address = getAddress(given)
  const onchain = await client.getCode({ address })
  const stripMetadata = code => code.toLowerCase().slice(0, code.length - (parseInt(code.slice(-4), 16) + 2) * 2)
  const local = artifactOf(name).deployedBytecode.object
  if (!onchain || stripMetadata(onchain) !== stripMetadata(local)) {
    throw new Error(`The code at ${address} is not this build of ${name}: deploy it again, without --facet-address.`)
  }
  console.log(`  ${name.padEnd(20)} ${address}  (reused, its code matches)`)
  return { address, hash: null, gasUsed: 0n }
}

const FEE_SAFE_VERSION = [3, 2, 0]
function versionAtLeast(version, minimum) {
  const parts = String(version).split('.').map(Number)
  if (parts.length !== minimum.length || parts.some(Number.isNaN)) return false
  for (let index = 0; index < minimum.length; index++) {
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index]
  }
  return true
}

// Owner calls that bring the contract at `address` in line with CONFIG — only the
// ones still missing, so a re-run (or a contract set up some other way) gets exactly the gap.
async function missingWrites(address) {
  const read = (functionName, args) => client.readContract({ address, abi: DIAMOND_ABI, functionName, args })
  const cirrus = FIXED.AetherCirrus.named
  const shares = address === DIAMOND && Boolean(await client.getCode({ address: cirrus }))
  const [targetsSet, tokensSet, strictTokenList, feeBps, feeRecipient, paused] = await Promise.all([
    Promise.all(CONFIG.externalTargets.map(target => read('allowedExternalTarget', [target]))),
    Promise.all(CONFIG.allowedTokens.map(token => read('allowedToken', [token]))),
    read('strictTokenList'),
    read('feeBps'),
    read('feeRecipient'),
    read('paused'),
  ])
  // A new version of AetherCirrus that is not there yet leaves the fee with the one before it.
  const recipient = shares ? cirrus : address === DIAMOND && feeRecipient !== zeroAddress ? feeRecipient : CONFIG.treasury
  const writes = []
  CONFIG.externalTargets.forEach((target, index) => {
    if (!targetsSet[index]) writes.push(['setExternalTarget', [target, true]])
  })
  CONFIG.allowedTokens.forEach((token, index) => {
    if (!tokensSet[index]) writes.push(['setAllowedToken', [token, true]])
  })
  if (CONFIG.strictTokenList && !strictTokenList) writes.push(['setStrictTokenList', [true]])
  const feeDiffers = feeBps !== CONFIG.feeBps ||
    (CONFIG.feeBps > 0 && feeRecipient.toLowerCase() !== recipient.toLowerCase())
  if (feeDiffers) writes.push(['setFee', [recipient, CONFIG.feeBps]])
  if (paused !== CONFIG.paused) writes.push(['setPaused', [CONFIG.paused]])
  const lock = readRecord()?.lock
  const discount = lock ? await read('feeDiscount').catch(() => null) : null
  if (discount) {
    const shape = (address, tiers) => [address.toLowerCase(), ...tiers.map(tier => `${tier.minLocked}:${tier.discountBps}`)].join()
    if (shape(...discount) !== shape(lock, CONFIG.feeTiers)) writes.push(['setFeeDiscount', [lock, CONFIG.feeTiers]])
  }
  return writes
}

const describeWrite = ([functionName, args]) =>
  `${functionName}(${args.map(arg => (Array.isArray(arg) ? arg.map(tier => `${formatEther(tier.minLocked)}: ${tier.discountBps} bps`).join(', ') : arg)).join(', ')})`

async function applyWrites(wallet, address, writes) {
  for (const [functionName, args] of writes) {
    await sendWrite(wallet, address, functionName, args)
    console.log(`  ${describeWrite([functionName, args])} ✓`)
  }
  const left = await missingWrites(address)
  console.log(`  Configuration: ${left.length ? `${left.length} STILL MISSING` : 'complete ✓'}`)
}

// Publishes one contract's source on one explorer. An explorer needs a moment to index a fresh contract
// and can keep a request queued for longer than forge waits, so those answers are asked about again.
async function verifyOn(explorer, apiKey, name, address, constructorArgs) {
  const args = ['verify-contract', address, `${SOURCES[contractOf(name)]}:${contractOf(name)}`, '--chain', 'sepolia', '--watch', ...explorer.args]
  if (constructorArgs) args.push('--constructor-args', constructorArgs)
  if (flag('--again')) args.push('--skip-is-verified-check')
  let result
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(done => setTimeout(done, 20_000))
    let text
    let ok = true
    try {
      // The key goes through the environment, so it never shows up in the process list.
      const env = { ...process.env, ETHERSCAN_API_KEY: apiKey }
      text = execFileSync(FORGE, args, { cwd: CONTRACTS_DIR, encoding: 'utf8', stdio: 'pipe', env })
    } catch (error) {
      text = `${error.stdout ?? ''}${error.stderr ?? ''}`
      ok = false
    }
    text = text.replaceAll(apiKey, '***')
    if (/already verified/i.test(text)) result = 'already verified ✓'
    else if (ok) result = 'verified ✓'
    else result = `FAILED: ${text.split(LF).map(line => line.trim()).filter(Boolean).slice(-2).join(' ').slice(0, 160)}`
    if (!result.startsWith('FAILED') || !/pending|queue|unable to locate|not found/i.test(text)) break
  }
  console.log(`  ${name.padEnd(20)} ${address} ${explorer.label}: ${result}`)
  return !result.startsWith('FAILED')
}

// After a deployment: publish the new contract's source wherever there is a key for it.
async function publishSource(name, address, constructorArgs) {
  if (!FORGE) return
  for (const explorer of Object.values(EXPLORERS)) {
    const apiKey = deployEnv(explorer.keyName)
    if (apiKey) await verifyOn(explorer, apiKey, name, address, constructorArgs)
    else console.log(`  ${name}: no ${explorer.keyName}, so not verified on ${explorer.label}. By hand: ${explorer.contractPage(address)}`)
  }
}

const aetherArgs = (owner, cutFacet) => encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [owner, cutFacet])
const lockArgs = () => encodeAbiParameters([{ type: 'address' }], [CONFIG.aetherToken])

const readRecord = () => (existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, 'utf8')) : null)
function writeRecord(record) {
  mkdirSync(dirname(RECORD), { recursive: true })
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}${LF}`)
}

// --verify-etherscan / --verify-blockscout: verify every contract of the recorded deployment.
const explorer = Object.entries(EXPLORERS).find(([name]) => flag(`--verify-${name}`))?.[1]
if (explorer) {
  const record = readRecord()
  if (!record?.diamond) throw new Error('contracts/deployments/sepolia.json is missing: deploy the diamond first.')
  const apiKey = deployEnv(explorer.keyName)
  if (!apiKey) throw new Error(`${explorer.keyName} is not set in .env.deploy (free at ${explorer.keyPage}).`)
  if (!FORGE) throw new Error('forge (Foundry) was not found.')
  const targets = [
    ['Aether', record.diamond, aetherArgs(record.owner, record.facets.DiamondCutFacet)],
    ...Object.entries(record.facets).map(([name, address]) => [name, address]),
    ['AetherInit', record.init],
    ...(record.lock ? [['AetherLock', record.lock, lockArgs()]] : []),
    ...Object.entries(record.fixed ?? {}).map(([name, address]) => [name, address, constructorArgsOf(name)]),
  ]
  if (dryRun) {
    for (const [name, address] of targets) console.log(`  ${name.padEnd(20)} ${address}`)
    console.log(`[dry-run] ${targets.length} contracts to verify on ${explorer.label}, API key found. Nothing was sent.`)
    await finish()
  }
  console.log(`${LF}Verifying ${targets.length} contracts on ${explorer.label} (Sepolia)...`)
  let verified = 0
  for (const target of targets) if (await verifyOn(explorer, apiKey, ...target)) verified++
  console.log(`${LF}${verified}/${targets.length} contracts verified on ${explorer.label}.`)
  await finish(verified === targets.length ? 0 : 1)
}

// --deploy-lock: the lock is recorded next to the diamond, and --configure then points the diamond at it.
if (flag('--deploy-lock')) {
  const record = readRecord()
  if (!record?.diamond) throw new Error('contracts/deployments/sepolia.json is missing: deploy the diamond first.')
  if (record.lock) throw new Error(`AetherLock is already deployed at ${record.lock}. A second one would strand what is locked there.`)
  console.log(`${LF}AetherLock for ${CONFIG.aetherToken}${rpcNote}`)
  if (dryRun) {
    const data = encodeDeployData({ abi: artifactOf('AetherLock').abi, bytecode: artifactOf('AetherLock').bytecode.object, args: [CONFIG.aetherToken] })
    console.log(`[dry-run] ~${await client.estimateGas({ data })} gas. No transaction was sent.`)
    await finish()
  }
  const { wallet } = await signer(`${LF}Deployer private key (hidden): `)
  if ((await confirm("  Type 'lock' to deploy: ")) !== 'lock') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  const { address } = await deployContract(wallet, 'AetherLock', [CONFIG.aetherToken])
  writeRecord({ ...record, lock: address })
  if (verify) await publishSource('AetherLock', address, lockArgs())
  await finish()
}

async function deployFixed(wallet, name, address, data) {
  const hash = await sendTracked(wallet.account, nonce => wallet.sendTransaction({ to: CREATE2_FACTORY, data: concat([NO_SALT, data]), nonce }))
  const receipt = await client.waitForTransactionReceipt({ hash })
  // The endpoint that answers may be a block behind the one that had the receipt.
  let code
  for (let attempt = 0; receipt.status === 'success' && !code && attempt < 10; attempt++) {
    if (attempt) await new Promise(done => setTimeout(done, 3_000))
    code = await client.getCode({ address })
  }
  if (!code) throw new Error(`Deploying ${name} failed: ${hash}`)
  console.log(`  deployed ✓ (gas ${receipt.gasUsed}) ${hash}`)
}

// Where code that can be replaced keeps its values. New code reads what the old left behind, so everything has to stay
// where it was and new values may only follow: at the end, or at the end of what is kept per account.
function storageOf(name) {
  const { storage, types } = artifactOf(name).storageLayout
  const describe = id => {
    const { label, numberOfBytes, members, key, value, base } = types[id]
    return {
      type: label,
      bytes: Number(numberOfBytes),
      ...(members ? { members: members.map(entry) } : {}),
      ...(key ? { key: describe(key), value: describe(value) } : {}),
      ...(base ? { base: describe(base) } : {}),
    }
  }
  const entry = ({ label, slot, offset, type }) => ({ name: label, slot: Number(slot), offset, ...describe(type) })
  return storage.map(entry)
}

// What new code would read differently, in words.
function storageMoves(live, next, path = '') {
  return live.flatMap((old, index) => {
    const where = `${path}${old.name}`
    const now = next[index]
    if (!now) return [`${where} is gone`]
    if (now.name !== old.name || now.slot !== old.slot || now.offset !== old.offset) return [`${where} (slot ${old.slot}) is now ${now.name} (slot ${now.slot})`]
    return typeMoves(old, now, where, false)
  })
}
function typeMoves(old, now, where, mayGrow) {
  if (now.type !== old.type || (now.bytes !== old.bytes && !mayGrow)) return [`${where} was ${old.type} (${old.bytes} bytes) and is now ${now.type} (${now.bytes} bytes)`]
  // Every value of a mapping has its own place, so those can grow without running into the next one.
  return [
    ...(old.members ? storageMoves(old.members, now.members, `${where}.`) : []),
    ...(old.key ? [...typeMoves(old.key, now.key, `${where} key`, false), ...typeMoves(old.value, now.value, `${where} value`, true)] : []),
    ...(old.base ? typeMoves(old.base, now.base, `${where} item`, false) : []),
  ]
}

// --deploy <Contract>: put one of the contracts with a fixed address on chain. Anyone can; what is
// deployed is the same whoever sends it.
const fixedName = option('--deploy')
if (flag('--deploy')) {
  const fixed = FIXED[fixedName]
  if (!fixed) throw new Error(`Unknown contract: ${fixedName}. Choose from: ${Object.keys(FIXED).join(', ')}`)
  const data = creationCodeOf(fixedName)
  const address = create2AddressOf(data)
  console.log(`${LF}${fixedName} at ${address}${rpcNote}`)
  console.log(`  arguments: ${fixed.args.join(', ')}`)
  if (address !== fixed.named && !UPGRADABLE[fixedName] && (await client.getCode({ address: fixed.named }))) {
    console.log(`  Already deployed at ${fixed.named}, from an earlier version of its code or of what it imports. Nothing to send.`)
    console.log('  To deploy this version as well, put its address on file first (in the app, or in CONFIG here).')
    await finish()
  }
  if (address !== fixed.named) throw new Error(`${fixed.named} is on file for it, but it now comes to ${address}. Its code, arguments or compiler changed: update that first (in the app, or in CONFIG here). For ${Object.keys(UPGRADABLE).join(' and ')} once live: --propose-upgrade.`)
  const needed = [CREATE2_FACTORY, ...fixed.args.filter(arg => typeof arg === 'string' && isAddress(arg) && arg !== CONFIG.treasury)]
  const [existing, ...codes] = await Promise.all([address, ...needed].map(target => client.getCode({ address: target })))
  const missing = needed.filter((_, index) => !codes[index])
  if (missing.length) throw new Error(`Nothing is deployed at ${missing.join(', ')} yet, which it needs.`)
  const remember = () => {
    const record = readRecord()
    const storage = UPGRADABLE[fixedName] ? { [UPGRADABLE[fixedName].storage]: storageOf(fixedName) } : {}
    if (record) writeRecord({ ...record, fixed: { ...record.fixed, [fixedName]: address }, ...storage })
  }
  if (existing) {
    remember()
    console.log('  Already deployed. Nothing to send.')
    await finish()
  }
  if (dryRun) {
    console.log(`[dry-run] ~${await client.estimateGas({ to: CREATE2_FACTORY, data: concat([NO_SALT, data]) })} gas. No transaction was sent.`)
    await finish()
  }
  const { wallet } = await signer(`${LF}Deployer private key (hidden): `)
  if ((await confirm("  Type 'deploy' to send it: ")) !== 'deploy') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  await deployFixed(wallet, fixedName, address, data)
  remember()
  if (verify) await publishSource(fixedName, address, constructorArgsOf(fixedName))
  await finish()
}

// --propose-upgrade, --finish-upgrade, --cancel-upgrade: new code for the staking programs, or for
// AetherLenticular when that is named after it. It is named first and takes over in a second transaction,
// so that anyone who does not want it can take their stake out.
const upgradeStep = ['--propose-upgrade', '--finish-upgrade', '--cancel-upgrade'].find(flag)
if (upgradeStep) {
  const name = /^Aether/.test(option(upgradeStep) ?? '') ? option(upgradeStep) : 'AetherStratus'
  const { zephyr: zephyrName, keeps, storage: storageKey } = UPGRADABLE[name] ?? {}
  if (!zephyrName) throw new Error(`${name} cannot be upgraded this way. Choose from: ${Object.keys(UPGRADABLE).join(', ')}`)
  const zephyr = FIXED[zephyrName].named
  if (!(await client.getCode({ address: zephyr }))) throw new Error(`${zephyrName} is not deployed yet: --deploy ${zephyrName}`)
  const record = readRecord()
  const abi = artifactOf('AetherZephyr').abi
  const read = functionName => client.readContract({ address: zephyr, abi, functionName })
  const [live, pending, readyAt, delay, owner] = await Promise.all([
    read('implementation'), read('pending'), read('readyAt'), read('delay'),
    client.readContract({ address: DIAMOND, abi: DIAMOND_ABI, functionName: 'owner' }),
  ])
  const when = seconds => new Date(Number(seconds) * 1000).toLocaleString()
  console.log(`${LF}${name} named by ${zephyr}${rpcNote} (owner ${owner})`)
  console.log(`  live     ${live}`)
  console.log(`  waiting  ${pending === zeroAddress ? '-' : `${pending}, from ${when(readyAt)}`}`)

  const data = creationCodeOf(name)
  const next = create2AddressOf(data)
  const storage = storageOf(name)
  if (upgradeStep === '--propose-upgrade') {
    if (next === live) throw new Error(`The ${name} of this repo is the code that is live already.`)
    if (next === pending) throw new Error('It is waiting already: --finish-upgrade, or --cancel-upgrade first.')
    if (!record?.[storageKey]) throw new Error('The storage of the live code is not on record, so it cannot be compared.')
    const moves = storageMoves(record[storageKey], storage)
    if (moves.length) throw new Error(`The new code would read what is stored wrongly:${LF}  - ${moves.join(`${LF}  - `)}`)
    const code = artifactOf(name).abi
    const fixedIn = await Promise.all(keeps.map(functionName => client.readContract({ address: live, abi: code, functionName })))
    if (fixedIn.join() !== FIXED[name].args.map(address => getAddress(address)).join()) throw new Error(`The live code works with ${fixedIn.join(', ')}, and the new one would with ${FIXED[name].args.join(', ')}.`)
    console.log(`  next     ${next}`)
    console.log(`  Everything stored stays where it is${storage.length > record[storageKey].length ? `, and ${storage.slice(record[storageKey].length).map(({ name }) => name).join(', ')} comes after it` : ''}. It can take over ${Number(delay) / 60} minutes after this.`)
  } else if (pending === zeroAddress) {
    throw new Error('No code is waiting: --propose-upgrade first.')
  } else if (upgradeStep === '--finish-upgrade') {
    if (next !== pending) throw new Error(`The code that is waiting is not the ${name} of this repo, which comes to ${next}.`)
    const { timestamp } = await client.getBlock()
    if (timestamp < readyAt) throw new Error(`It can take over from ${when(readyAt)}.`)
  }
  if (dryRun) {
    console.log('[dry-run] No transaction was sent.')
    await finish()
  }
  const { account, wallet } = await signer(`${LF}Owner private key (hidden): `)
  if (account.address !== owner) throw new Error(`This key belongs to ${account.address}. Only the owner can do this.`)
  const word = upgradeStep.slice(2).split('-')[0]
  if ((await confirm(`  Type '${word}' to go on: `)) !== word) {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  if (word === 'propose') {
    if (await client.getCode({ address: next })) console.log('  deployed already')
    else await deployFixed(wallet, name, next, data)
  }
  const [functionName, args] = { propose: ['propose', [next]], finish: ['upgrade', []], cancel: ['cancel', []] }[word]
  const { gasUsed } = await sendWrite(wallet, zephyr, functionName, args, abi)
  if (word === 'finish') {
    const now = await read('implementation')
    if (now !== next) throw new Error(`${zephyr} names ${now}, not ${next}.`)
    if (record) writeRecord({ ...record, fixed: { ...record.fixed, [name]: next }, [storageKey]: storage })
  }
  console.log(`  ${functionName} ✓ (gas ${gasUsed})${word === 'propose' ? ` — it can take over from ${when(await read('readyAt'))}` : ''}`)
  if (word === 'propose' && verify) await publishSource(name, next, constructorArgsOf(name))
  await finish()
}

// --open-pool <aUSD> --with <AETHER>: the first deposit in the pool whose tokens are staked. The two
// amounts set its price, so the pool must still be empty: afterwards anyone can add on the pool's page.
// aUSD the wallet does not have yet is minted from its USDC, one for one.
if (flag('--open-pool')) {
  const [usd, aether] = [parseUnits(option('--open-pool') ?? '0', 6), parseEther(option('--with') ?? '0')]
  if (usd <= 0n || aether <= 0n) throw new Error('Say how much of each: --open-pool <aUSD> --with <AETHER>')
  const router = namedIn('src/swap/quoteConfig.js', /V2_ROUTER = '(0x[0-9a-fA-F]{40})'/)
  const factory = namedIn('src/swap/quoteConfig.js', /V2_FACTORY = '(0x[0-9a-fA-F]{40})'/)
  const abi = parseAbi([
    'function getPair(address, address) view returns (address)',
    'function totalSupply() view returns (uint256)',
    'function addLiquidity(address, address, uint256, uint256, uint256, uint256, address, uint256) returns (uint256, uint256, uint256)',
  ])
  const pairNow = () => client.readContract({ address: factory, abi, functionName: 'getPair', args: [AUSD, CONFIG.aetherToken] })
  const existing = await pairNow()
  if (existing !== zeroAddress && (await client.readContract({ address: existing, abi, functionName: 'totalSupply' }))) {
    throw new Error(`The pool ${existing} already has a price. Add to it on its page in the app.`)
  }
  console.log(`${LF}First deposit in the Uniswap V2 pool aUSD/AETHER${rpcNote}`)
  console.log(`  ${formatUnits(usd, 6)} aUSD and ${formatEther(aether)} AETHER: 1 AETHER = ${(Number(formatUnits(usd, 6)) / Number(formatEther(aether))).toPrecision(6)} aUSD`)
  if (dryRun) {
    console.log('[dry-run] No transaction was sent.')
    await finish()
  }
  const { account, wallet } = await signer(`${LF}Private key of the wallet that deposits (hidden): `)
  const held = address => client.readContract({ address, abi: TOKEN_ABI, functionName: 'balanceOf', args: [account.address] })
  const [usdHeld, usdcHeld, aetherHeld] = await Promise.all([AUSD, CONFIG.usdc, CONFIG.aetherToken].map(held))
  const minted = usd > usdHeld ? usd - usdHeld : 0n
  if (minted > usdcHeld) throw new Error(`${account.address} holds ${formatUnits(usdHeld, 6)} aUSD and ${formatUnits(usdcHeld, 6)} USDC, less than that.`)
  if (aetherHeld < aether) throw new Error(`${account.address} holds ${formatEther(aetherHeld)} AETHER, less than that.`)
  if (minted) console.log(`  ${formatUnits(minted, 6)} aUSD of it is minted first, from as much USDC`)
  if ((await confirm(`  Type 'open' to deposit it from ${account.address}: `)) !== 'open') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  if (minted) {
    await sendWrite(wallet, CONFIG.usdc, 'approve', [AUSD, minted], TOKEN_ABI)
    await sendWrite(wallet, AUSD, 'mint', [account.address, minted], parseAbi(['function mint(address, uint256)']))
  }
  await sendWrite(wallet, AUSD, 'approve', [router, usd], TOKEN_ABI)
  await sendWrite(wallet, CONFIG.aetherToken, 'approve', [router, aether], TOKEN_ABI)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1_200)
  const { gasUsed } = await sendWrite(wallet, router, 'addLiquidity', [AUSD, CONFIG.aetherToken, usd, aether, usd, aether, account.address, deadline], abi)
  const pair = await pairNow()
  console.log(`  open ✓ (gas ${gasUsed}) ${pair}`)
  if (pair !== LP_TOKEN) throw new Error(`The app has ${LP_TOKEN} on file for this pool: update LP_TOKEN in src/swap/aetherStaking.ts first.`)
  await finish()
}

// --fund-staking <AETHER>, --fund-lp-staking <AETHER>: the budget is shared over the program's period and
// cannot be taken back. AetherStratus takes any amount: one too small for a whole new period at the rate
// that is running makes it last longer instead.
const fundFlag = ['--fund-staking', '--fund-lp-staking'].find(flag)
if (fundFlag) {
  const [name, code] = fundFlag === '--fund-staking' ? ['AetherCumulus', 'AetherCumulus'] : ['AetherStratusLP', 'AetherStratus']
  const staking = FIXED[name].named
  const amount = parseEther(option(fundFlag) ?? '0')
  const abi = artifactOf(code).abi
  if (amount <= 0n) throw new Error(`Say how much AETHER to pay in: ${fundFlag} <AETHER>`)
  if (!(await client.getCode({ address: staking }))) throw new Error(`${name} is not deployed yet: --deploy ${name}`)
  const [[, left], period] = await Promise.all(['program', 'period'].map(functionName => client.readContract({ address: staking, abi, functionName })))
  const days = Number(period) / 86_400
  console.log(`${LF}Staking rewards of ${name} at ${staking}${rpcNote}`)
  console.log(`  ${formatEther(amount)} AETHER on top of the ${formatEther(left)} left, over ${days} days at most`)
  console.log('  It cannot be taken back: only stakers can claim it.')
  if (dryRun) {
    console.log('[dry-run] No transaction was sent.')
    await finish()
  }
  const { account, wallet } = await signer(`${LF}Private key of the wallet that pays (hidden): `)
  const balance = await client.readContract({ address: CONFIG.aetherToken, abi: TOKEN_ABI, functionName: 'balanceOf', args: [account.address] })
  if (balance < amount) throw new Error(`${account.address} holds ${formatEther(balance)} AETHER, less than that.`)
  if ((await confirm(`  Type 'fund' to pay it from ${account.address}: `)) !== 'fund') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  await sendWrite(wallet, CONFIG.aetherToken, 'approve', [staking, amount], TOKEN_ABI)
  const { gasUsed } = await sendWrite(wallet, staking, 'fund', [amount], abi)
  const [perSecond] = await client.readContract({ address: staking, abi, functionName: 'program' })
  console.log(`  paid in ✓ (gas ${gasUsed}) — ${formatEther(perSecond * 86_400n)} AETHER a day`)
  await finish()
}

// --keeper <address>: who swaps the fees held for the dividends. It cannot send them anywhere else, nor
// sell for much less than the last sale brought.
if (flag('--keeper')) {
  const cirrus = FIXED.AetherCirrus.named
  const keeper = getAddress(option('--keeper') ?? '')
  const abi = artifactOf('AetherCirrus').abi
  if (!(await client.getCode({ address: cirrus }))) throw new Error('AetherCirrus is not deployed yet: --deploy AetherCirrus')
  const current = await client.readContract({ address: cirrus, abi, functionName: 'operator' })
  console.log(`${LF}Keeper of ${cirrus}${rpcNote}`)
  console.log(`  ${current} -> ${keeper}`)
  if (current === keeper) {
    console.log('  Already set. Nothing to send.')
    await finish()
  }
  if (dryRun) {
    console.log('[dry-run] No transaction was sent.')
    await finish()
  }
  const { wallet } = await signer(`${LF}Owner private key (hidden): `)
  if ((await confirm("  Type 'keeper' to set it: ")) !== 'keeper') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  const { gasUsed } = await sendWrite(wallet, cirrus, 'setOperator', [keeper], abi)
  console.log(`  set ✓ (gas ${gasUsed})`)
  await finish()
}

// --fund-keeper <ETH>: gas for the keeper. It goes to the address AetherCirrus names, never to a typed one.
if (flag('--fund-keeper')) {
  const cirrus = FIXED.AetherCirrus.named
  const amount = parseEther(option('--fund-keeper') ?? '0')
  if (amount <= 0n) throw new Error('Say how much ETH to send: --fund-keeper <ETH>')
  if (!(await client.getCode({ address: cirrus }))) throw new Error('AetherCirrus is not deployed yet: --deploy AetherCirrus')
  const keeper = await client.readContract({ address: cirrus, abi: artifactOf('AetherCirrus').abi, functionName: 'operator' })
  if (keeper === zeroAddress) throw new Error('AetherCirrus has no keeper yet: --keeper <address>')
  const held = await client.getBalance({ address: keeper })
  console.log(`${LF}Gas for the keeper ${keeper}${rpcNote}`)
  console.log(`  ${formatEther(amount)} ETH on top of the ${formatEther(held)} it holds`)
  if (dryRun) {
    console.log('[dry-run] No transaction was sent.')
    await finish()
  }
  const { account, wallet } = await signer(`${LF}Private key of the wallet that pays (hidden): `)
  if ((await confirm(`  Type 'gas' to send it from ${account.address}: `)) !== 'gas') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  const hash = await sendTracked(account, nonce => wallet.sendTransaction({ to: keeper, value: amount, nonce }))
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`Sending the ETH failed: ${hash}`)
  console.log(`  sent ✓ ${hash}`)
  await finish()
}

// --configure <address>: apply the configuration above to an existing deployment.
const configureAddress = option('--configure')
if (configureAddress) {
  const address = getAddress(configureAddress)
  const read = functionName => client.readContract({ address, abi: DIAMOND_ABI, functionName })
  const [owner, version] = await Promise.all([read('owner'), read('VERSION').catch(() => '?')])
  const writes = await missingWrites(address)
  console.log(`${LF}Configuration of ${address}${rpcNote}: VERSION ${version}, owner ${owner}`)
  // Before 3.2.0 execute() checked minAmountOut against the output BEFORE taking the fee, so with a
  // fee on a swap could pay the recipient less than the minimum they signed.
  if (CONFIG.feeBps > 0 && !versionAtLeast(version, FEE_SAFE_VERSION)) {
    throw new Error(`The fee must stay off on VERSION ${version}. Upgrade first: npm run deploy:aggregator -- --upgrade AetherSwapFacet`)
  }
  if (!writes.length) {
    console.log('  Already configured. Nothing to send.')
    await finish()
  }
  console.log('  Not set yet:')
  for (const write of writes) console.log(`    - ${describeWrite(write)}`)
  if (dryRun) {
    console.log('[dry-run] No transaction was sent.')
    await finish()
  }
  const { account, wallet } = await signer(`${LF}Private key of the owner ${owner} (hidden): `)
  if (account.address.toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`This key belongs to ${account.address}, not to the owner ${owner}. Only the owner can do this.`)
  }
  if ((await confirm(`  Type 'configure' to send ${writes.length} ${writes.length === 1 ? 'transaction' : 'transactions'}: `)) !== 'configure') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  await applyWrites(wallet, address, writes)
  await finish()
}

// --upgrade <Facet>: deploy a new version of one facet and cut it in. Selectors the new version
// has are added or replaced; selectors only the old version had are removed.
const upgradeFacet = option('--upgrade')
if (upgradeFacet) {
  if (![...FACETS, 'DiamondCutFacet'].includes(upgradeFacet)) {
    throw new Error(`Unknown facet: ${upgradeFacet}. Choose from: ${[...FACETS, 'DiamondCutFacet'].join(', ')}`)
  }
  const record = readRecord()
  const diamond = getAddress(option('--diamond') ?? record?.diamond ?? zeroAddress)
  if (diamond === zeroAddress) throw new Error('The address of the diamond is not known: pass --diamond <address>.')
  const read = functionName => client.readContract({ address: diamond, abi: DIAMOND_ABI, functionName })
  const [owner, facets] = await Promise.all([read('owner'), read('facets')])
  const servedBy = new Map(facets.flatMap(facet => facet.functionSelectors.map(selector => [selector, facet.facetAddress])))
  const next = selectorsOf(upgradeFacet)
  const oldFacets = new Set(next.map(selector => servedBy.get(selector)).filter(Boolean))
  const oldSelectors = facets.filter(facet => oldFacets.has(facet.facetAddress)).flatMap(facet => facet.functionSelectors)
  const add = next.filter(selector => !servedBy.has(selector))
  const replace = next.filter(selector => servedBy.has(selector))
  const remove = oldSelectors.filter(selector => !next.includes(selector))

  console.log(`${LF}Upgrade of ${upgradeFacet} in the diamond ${diamond}${rpcNote} (owner ${owner})`)
  console.log(`  old facet: ${[...oldFacets].join(', ') || '-'}`)
  console.log(`  functions: ${add.length} added · ${replace.length} replaced · ${remove.length} removed`)
  if (dryRun) {
    const gas = await client.estimateGas({ account: owner, data: artifactOf(upgradeFacet).bytecode.object })
    console.log(`[dry-run] ~${gas} gas for the new facet, then one diamondCut. No transaction was sent.`)
    await finish()
  }
  const { account, wallet } = await signer(`${LF}Private key of the owner ${owner} (hidden): `)
  if (account.address.toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`This key belongs to ${account.address}, not to the owner ${owner}. Only the owner can upgrade.`)
  }
  if ((await confirm("  Type 'upgrade' to go on: ")) !== 'upgrade') {
    console.log('Cancelled. No transaction was sent.')
    await finish()
  }
  const deployed = await facetForUpgrade(wallet, upgradeFacet)
  const cut = [
    add.length && { facetAddress: deployed.address, action: 0, functionSelectors: add },
    replace.length && { facetAddress: deployed.address, action: 1, functionSelectors: replace },
    remove.length && { facetAddress: zeroAddress, action: 2, functionSelectors: remove },
  ].filter(Boolean)
  await sendWrite(wallet, diamond, 'diamondCut', [cut, zeroAddress, '0x'])
  const now = await client.readContract({ address: diamond, abi: DIAMOND_ABI, functionName: 'facetAddress', args: [next[0]] })
  console.log(`  diamondCut ✓ — ${upgradeFacet} is now served by ${now}`)
  if (record?.diamond && getAddress(record.diamond) === diamond) {
    record.history = [...(record.history ?? []), { facet: upgradeFacet, from: [...oldFacets], to: deployed.address, at: new Date().toISOString() }]
    record.facets[upgradeFacet] = deployed.address
    record.version = await read('VERSION').catch(() => record.version)
    writeRecord(record)
  }
  if (verify) await publishSource(upgradeFacet, deployed.address)
  await finish()
}

// Default: deploy the whole diamond.
const initArgs = [CONFIG.weth, CONFIG.v3Router, CONFIG.permit2, CONFIG.universalRouter, CONFIG.externalTargets]
console.log(`${LF}Aether Diamond (EIP-2535), deploy to Sepolia${rpcNote}`)
console.log(`  Facets: DiamondCutFacet, ${FACETS.join(', ')} + AetherInit`)
console.log('  Configuration:')
console.log(`    weth ${CONFIG.weth}`)
console.log(`    v3Router ${CONFIG.v3Router}`)
console.log(`    permit2 ${CONFIG.permit2}`)
console.log(`    universalRouter ${CONFIG.universalRouter}`)
console.log(`    more external targets: ${CONFIG.externalTargets.join(', ') || '-'}`)
console.log(`    fee ${CONFIG.feeBps} bps, strictTokenList ${CONFIG.strictTokenList}, allowed tokens ${CONFIG.allowedTokens.length}, paused ${CONFIG.paused}`)

const creations = ['DiamondCutFacet', ...FACETS, 'AetherInit']
if (dryRun) {
  const gasPrice = await client.getGasPrice()
  let total = 0n
  for (const name of creations) {
    const gas = await client.estimateGas({ data: artifactOf(name).bytecode.object })
    total += gas
    console.log(`  ${name.padEnd(20)} ~${gas} gas`)
  }
  console.log(`${LF}[dry-run] ${creations.length} contracts, ~${total} gas (~${formatEther(total * gasPrice)} ETH at the gas price now),`)
  console.log('[dry-run] plus the Aether contract (the diamond) and one diamondCut. No transaction was sent.')
  await finish()
}

const { account, wallet } = await signer(`${LF}Deployer private key (hidden): `)
const balance = await client.getBalance({ address: account.address })
console.log(`${LF}  Deployer, and owner of the diamond: ${account.address} (holds ${formatEther(balance)} ETH)`)
console.log(`  ${creations.length + 2} transactions: ${creations.length} contracts, Aether (the diamond), then diamondCut + init.`)
if ((await confirm("  Type 'deploy' to go on: ")) !== 'deploy') {
  console.log('Cancelled. No transaction was sent.')
  await finish()
}

const deployed = {}
for (const name of creations) deployed[name] = await deployContract(wallet, name)
const diamondDeploy = await deployContract(wallet, 'Aether', [account.address, deployed.DiamondCutFacet.address])
const diamond = diamondDeploy.address

const cut = FACETS.map(name => ({ facetAddress: deployed[name].address, action: 0, functionSelectors: selectorsOf(name) }))
const initCalldata = encodeFunctionData({ abi: artifactOf('AetherInit').abi, functionName: 'init', args: initArgs })
const cutReceipt = await sendWrite(wallet, diamond, 'diamondCut', [cut, deployed.AetherInit.address, initCalldata])
console.log(`  diamondCut + init ✓ (gas ${cutReceipt.gasUsed})`)

const previousLock = readRecord()?.lock
await applyWrites(wallet, diamond, await missingWrites(diamond))
const readDiamond = functionName => client.readContract({ address: diamond, abi: DIAMOND_ABI, functionName })
const [version, owner, facets] = await Promise.all([readDiamond('VERSION'), readDiamond('owner'), readDiamond('facets')])
console.log(`  Check: VERSION ${version}, owner ${owner}, ${facets.length} facets in place`)

writeRecord({
  type: 'EIP-2535 diamond',
  version,
  diamond,
  owner,
  deployTx: diamondDeploy.hash,
  cutTx: cutReceipt.transactionHash,
  facets: Object.fromEntries(['DiamondCutFacet', ...FACETS].map(name => [name, deployed[name].address])),
  init: deployed.AetherInit.address,
  ...(previousLock ? { lock: previousLock } : {}),
  deployedAt: new Date().toISOString(),
})

if (verify) {
  for (const name of creations) await publishSource(name, deployed[name].address)
  await publishSource('Aether', diamond, aetherArgs(account.address, deployed.DiamondCutFacet.address))
}

console.log(`${LF}Done. Address of the aggregator (diamond): ${diamond}`)
console.log(`Put it in .env.local, then restart the dev server:${LF}  NEXT_PUBLIC_AETHER_AGGREGATOR_ADDRESS=${diamond}${LF}`)
await finish()
