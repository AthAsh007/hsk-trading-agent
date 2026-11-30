import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Chain,
  type PublicClient,
  type WalletClient,
  type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Network } from "../config";
import type { Market, PoolState, Quote, Side } from "../types";
import { erc20Abi, poolAbi, quoterV2Abi, swapRouter02Abi, weth9Abi } from "./abis";
import { fromUnits, impactBps, poolPrice, quoteFromPool, toUnits } from "./price";

/** Native HSK kept back for gas when wrapping. */
export const GAS_RESERVE_HSK = 0.02;

export function toChain(n: Network): Chain {
  return defineChain({
    id: n.chainId,
    name: n.name,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [n.rpcUrl] } },
    blockExplorers: { default: { name: "Blockscout", url: n.explorer } },
  });
}

/** Read-only access to pools. Used for prices in every mode. */
export class PoolReader {
  readonly client: PublicClient;
  private token0 = new Map<string, `0x${string}`>();

  constructor(readonly network: Network) {
    this.client = createPublicClient({ chain: toChain(network), transport: http(network.rpcUrl, { timeout: 15_000, retryCount: 2 }) });
  }

  async readPool(market: Market): Promise<PoolState> {
    const pool = market.pool;
    let t0 = this.token0.get(pool);
    if (!t0) {
      t0 = (await this.client.readContract({ address: pool, abi: poolAbi, functionName: "token0" })) as `0x${string}`;
      this.token0.set(pool, t0);
    }
    const [slot0, liquidity, block] = await Promise.all([
      this.client.readContract({ address: pool, abi: poolAbi, functionName: "slot0" }),
      this.client.readContract({ address: pool, abi: poolAbi, functionName: "liquidity" }),
      this.client.getBlockNumber(),
    ]);
    return { sqrtPriceX96: slot0[0], liquidity, token0: t0, block };
  }

  /** QuoterV2 when the network has one, pool math otherwise. */
  async quote(market: Market, side: Side, amountIn: number, state?: PoolState): Promise<Quote> {
    const st = state ?? (await this.readPool(market));
    const fallback = quoteFromPool(st, market, side, amountIn);
    if (!this.network.quoter || !(amountIn > 0)) return fallback;
    const [tin, tout] = side === "buy" ? [market.quote, market.base] : [market.base, market.quote];
    try {
      const r = await this.client.readContract({
        address: this.network.quoter,
        abi: quoterV2Abi,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn: tin.address, tokenOut: tout.address, amountIn: toUnits(amountIn, tin.decimals), fee: market.fee, sqrtPriceLimitX96: 0n }],
      });
      const amountOut = fromUnits(r[0], tout.decimals);
      const price = side === "buy" ? amountIn / amountOut : amountOut / amountIn;
      return { amountOut, price, impactBps: impactBps(side, poolPrice(st, market), price), feeBps: market.fee / 100, source: "quoter" };
    } catch {
      return fallback;
    }
  }
}

export interface SwapResult {
  txHash: `0x${string}`;
  amountIn: number;
  amountOut: number;
  gasUsed: bigint;
}

/** Signs and sends. Only exists in testnet and mainnet mode. */
export class Trader {
  readonly wallet: WalletClient;
  readonly account: Account;
  readonly reader: PoolReader;
  private chain: Chain;

  constructor(readonly network: Network, privateKey: `0x${string}`) {
    this.chain = toChain(network);
    this.account = privateKeyToAccount(privateKey);
    this.reader = new PoolReader(network);
    this.wallet = createWalletClient({ account: this.account, chain: this.chain, transport: http(network.rpcUrl, { timeout: 30_000 }) });
  }

  get address(): `0x${string}` {
    return this.account.address;
  }

  async tokenBalance(token: `0x${string}`, decimals: number): Promise<number> {
    const b = await this.reader.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [this.address] });
    return fromUnits(b, decimals);
  }

  async nativeBalance(): Promise<number> {
    return fromUnits(await this.reader.client.getBalance({ address: this.address }), 18);
  }

  private async send(req: Parameters<PublicClient["simulateContract"]>[0]): Promise<{ hash: `0x${string}`; gasUsed: bigint }> {
    // Simulate first: a revert here costs nothing and never reaches the chain.
    const { request } = await this.reader.client.simulateContract({ ...req, account: this.account } as any);
    const hash = await this.wallet.writeContract(request as any);
    const receipt = await this.reader.client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`transaction ${hash} reverted`);
    return { hash, gasUsed: receipt.gasUsed };
  }

  /**
   * Swap exact input through SwapRouter02.
   * - Wraps native HSK if the input token is WHSK and the wallet is short (keeps gas back).
   * - Approves exactly amountIn, never an unlimited allowance.
   * - amountOutMinimum must be > 0; the router reverts on a worse fill.
   */
  async swapExactIn(market: Market, side: Side, amountIn: number, minOut: number): Promise<SwapResult> {
    if (!(minOut > 0)) throw new Error("refusing to swap with amountOutMinimum = 0");
    const [tin, tout] = side === "buy" ? [market.quote, market.base] : [market.base, market.quote];
    const inUnits = toUnits(amountIn, tin.decimals);
    const minUnits = toUnits(minOut, tout.decimals);
    if (inUnits === 0n || minUnits === 0n) throw new Error("amount rounds to zero");

    const bal = await this.reader.client.readContract({ address: tin.address, abi: erc20Abi, functionName: "balanceOf", args: [this.address] });
    if (bal < inUnits) {
      if (tin.address.toLowerCase() !== this.network.whsk.toLowerCase()) throw new Error(`not enough ${tin.symbol}`);
      const need = inUnits - bal;
      const native = await this.reader.client.getBalance({ address: this.address });
      if (native - toUnits(GAS_RESERVE_HSK, 18) < need) throw new Error("not enough HSK to wrap and still pay gas");
      await this.send({ address: this.network.whsk, abi: weth9Abi, functionName: "deposit", value: need } as any);
    }

    const allowance = await this.reader.client.readContract({ address: tin.address, abi: erc20Abi, functionName: "allowance", args: [this.address, this.network.router] });
    if (allowance < inUnits) {
      await this.send({ address: tin.address, abi: erc20Abi, functionName: "approve", args: [this.network.router, inUnits] } as any);
    }

    const before = await this.reader.client.readContract({ address: tout.address, abi: erc20Abi, functionName: "balanceOf", args: [this.address] });
    const { hash, gasUsed } = await this.send({
      address: this.network.router,
      abi: swapRouter02Abi,
      functionName: "exactInputSingle",
      args: [{ tokenIn: tin.address, tokenOut: tout.address, fee: market.fee, recipient: this.address, amountIn: inUnits, amountOutMinimum: minUnits, sqrtPriceLimitX96: 0n }],
    } as any);
    const after = await this.reader.client.readContract({ address: tout.address, abi: erc20Abi, functionName: "balanceOf", args: [this.address] });
    return { txHash: hash, amountIn: fromUnits(inUnits, tin.decimals), amountOut: fromUnits(after - before, tout.decimals), gasUsed };
  }
}
