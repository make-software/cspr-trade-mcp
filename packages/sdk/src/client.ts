import { PublicKey, HttpHandler, RpcClient, PurseIdentifier, Transaction } from 'casper-js-sdk';

import { HttpClient } from './api/http.js';
import { TokensApi } from './api/tokens.js';
import { PairsApi, type PairQuery, type PaginatedResult } from './api/pairs.js';
import { QuotesApi } from './api/quotes.js';
import { LiquidityApi } from './api/liquidity.js';
import { RatesApi } from './api/rates.js';
import { CurrenciesApi } from './api/currencies.js';
import { SwapsApi } from './api/swaps.js';
import { TokenResolver } from './resolver/token-resolver.js';
import { CurrencyResolver } from './resolver/currency-resolver.js';
import {
  getNetworkConfig,
  GAS_COSTS,
  DEFAULT_SLIPPAGE_BPS,
  DEFAULT_DEADLINE_MINUTES,
  CSPR_TOKEN_ID,
  ZERO_HASH,
  PRICE_IMPACT_WARNING_THRESHOLD,
  PRICE_IMPACT_HIGH_THRESHOLD,
  SLIPPAGE_WARNING_THRESHOLD,
  type NetworkConfig,
} from './config.js';
import { toRawAmount, toFormattedAmount, calculateMinWithSlippage, calculateMaxWithSlippage } from './utils/amounts.js';
import {
  estimatePriceImpact as estimatePriceImpactHelper,
  estimateSlippage as estimateSlippageHelper,
  computeOptimalLiquidityAmounts as computeOptimalHelper,
  analyzeTrade as analyzeTradeHelper,
  type PriceImpactEstimate,
  type SlippageEstimate,
  type OptimalLiquidityResult,
  type TradeAnalysis,
} from './analysis/trade-analysis.js';
import { buildProxyWasmArgs } from './transactions/proxy-wasm.js';
import { getSwapEntryPoint, buildSwapInnerArgs, getSwapAttachedValue } from './transactions/swap.js';
import { buildAddLiquidityInnerArgs, buildRemoveLiquidityInnerArgs } from './transactions/liquidity.js';
import { buildApproveArgs } from './transactions/approve.js';
import { buildWasmTransaction, buildContractCallTransaction } from './transactions/transaction-builder.js';

import { getProxyCallerWasm } from './assets/index.js';
import { aggregateOHLCV, type RawSwap } from './analysis/price-history.js';
import type {
  Token, Pair, Quote, QuoteParams, QuoteType, Currency,
  LiquidityPosition, LiquidityPositionApiResponse, ImpermanentLoss,
  PortfolioValue, PositionStatus, UnrealizedPnL,
  TokenBalance, FTTokenOwnershipApiResponse, NativeCsprBalance,
  SwapParams, ApprovalParams, AddLiquidityParams, RemoveLiquidityParams,
  TransactionBundle, SubmitResult, Signer,
  SwapHistoryQuery, OHLCVCandle, PriceHistoryInterval,
} from './types/index.js';

export interface CsprTradeClientConfig {
  network: 'mainnet' | 'testnet';
  apiUrl?: string;
  routerPackageHash?: string;
  wcsprPackageHash?: string;
  signer?: Signer;
}

export class CsprTradeClient {
  private readonly http: HttpClient;
  private readonly tokensApi: TokensApi;
  private readonly pairsApi: PairsApi;
  private readonly quotesApi: QuotesApi;
  private readonly liquidityApi: LiquidityApi;
  private readonly ratesApi: RatesApi;
  private readonly currenciesApi: CurrenciesApi;
  private readonly swapsApi: SwapsApi;
  private readonly tokenResolver: TokenResolver;
  private readonly currencyResolver: CurrencyResolver;
  private readonly networkConfig: NetworkConfig;
  private readonly signer?: Signer;

  constructor(config: CsprTradeClientConfig) {
    const baseConfig = getNetworkConfig(config.network);
    this.networkConfig = {
      ...baseConfig,
      apiUrl: config.apiUrl ?? baseConfig.apiUrl,
      routerPackageHash: config.routerPackageHash ?? baseConfig.routerPackageHash,
      wcsprPackageHash: config.wcsprPackageHash ?? baseConfig.wcsprPackageHash,
    };
    this.signer = config.signer;

    this.http = new HttpClient(this.networkConfig.apiUrl);
    this.tokensApi = new TokensApi(this.http, this.networkConfig.wcsprPackageHash);
    this.pairsApi = new PairsApi(this.http);
    this.quotesApi = new QuotesApi(this.http);
    this.liquidityApi = new LiquidityApi(this.http);
    this.ratesApi = new RatesApi(this.http);
    this.currenciesApi = new CurrenciesApi(this.http);
    this.swapsApi = new SwapsApi(this.http);

    this.tokenResolver = new TokenResolver(() => this.tokensApi.getTokens());
    this.currencyResolver = new CurrencyResolver(() => this.currenciesApi.getCurrencies());
  }

  // --- Market Data ---

  async getTokens(currency?: string): Promise<Token[]> {
    const currencyId = currency ? await this.currencyResolver.resolveToId(currency) : undefined;
    return this.tokensApi.getTokens(currencyId);
  }

  async getPairs(opts?: PairQuery & { currency?: string }): Promise<PaginatedResult<Pair>> {
    const currencyId = opts?.currency ? await this.currencyResolver.resolveToId(opts.currency) : undefined;
    return this.pairsApi.getPairs({ ...opts, currencyId });
  }

  async getPairDetails(pairIdentifier: string, currency?: string): Promise<Pair> {
    const currencyId = currency ? await this.currencyResolver.resolveToId(currency) : undefined;
    return this.pairsApi.getPairDetails(pairIdentifier, currencyId);
  }

  async getQuote(params: QuoteParams): Promise<Quote> {
    const tokenIn = await this.tokenResolver.resolve(params.tokenIn);
    const tokenOut = await this.tokenResolver.resolve(params.tokenOut);

    const rawAmount = toRawAmount(params.amount, params.type === 'exact_in' ? tokenIn.decimals : tokenOut.decimals);

    // Quote API expects ZERO_HASH for native CSPR (matching frontend behavior)
    const quoteTokenIn = tokenIn.id === CSPR_TOKEN_ID ? ZERO_HASH : tokenIn.packageHash;
    const quoteTokenOut = tokenOut.id === CSPR_TOKEN_ID ? ZERO_HASH : tokenOut.packageHash;

    const apiQuote = await this.quotesApi.getQuote({
      tokenIn: quoteTokenIn,
      tokenOut: quoteTokenOut,
      amount: rawAmount,
      typeId: params.type === 'exact_in' ? 1 : 2,
    });

    // Resolve path symbols
    const tokens = await this.tokenResolver.getTokens();
    const pathSymbols = apiQuote.path.map(hash => {
      const wcsprHash = this.networkConfig.wcsprPackageHash.replace('hash-', '');
      if (hash.replace('hash-', '') === wcsprHash) return 'CSPR';
      const t = tokens.find(tk => tk.packageHash.replace('hash-', '') === hash.replace('hash-', ''));
      return t?.symbol ?? hash.slice(0, 12) + '...';
    });

    return {
      amountIn: apiQuote.amount_in,
      amountOut: apiQuote.amount_out,
      amountInFormatted: toFormattedAmount(apiQuote.amount_in, tokenIn.decimals),
      amountOutFormatted: toFormattedAmount(apiQuote.amount_out, tokenOut.decimals),
      executionPrice: apiQuote.execution_price,
      midPrice: apiQuote.mid_price,
      path: apiQuote.path,
      pathSymbols,
      priceImpact: apiQuote.price_impact,
      recommendedSlippageBps: apiQuote.recommended_slippage_bps,
      type: params.type,
      tokenInSymbol: tokenIn.symbol,
      tokenOutSymbol: tokenOut.symbol,
      tokenInDecimals: tokenIn.decimals,
      tokenOutDecimals: tokenOut.decimals,
    };
  }

  async getCurrencies(): Promise<Currency[]> {
    return this.currenciesApi.getCurrencies();
  }

  // --- Trade Analysis ---

  /**
   * Estimate price impact for a swap without building a transaction.
   * Fetches pool reserves automatically from the pair.
   */
  async estimatePriceImpact(params: {
    tokenIn: string;
    tokenOut: string;
    amount: string;
  }): Promise<PriceImpactEstimate> {
    const tokenIn = await this.tokenResolver.resolve(params.tokenIn);
    const tokenOut = await this.tokenResolver.resolve(params.tokenOut);
    const pair = await this.findPairForTokens(tokenIn.packageHash, tokenOut.packageHash);
    if (!pair) throw new Error(`No liquidity pool found for ${tokenIn.symbol}/${tokenOut.symbol}`);

    const [reserveIn, reserveOut, decimalsIn, decimalsOut] = this.orientReserves(
      pair, tokenIn.packageHash, tokenIn.decimals, tokenOut.decimals,
    );

    return estimatePriceImpactHelper(reserveIn, reserveOut, params.amount, decimalsIn, decimalsOut);
  }

  /**
   * Estimate slippage for a swap — expected output vs. spot price.
   */
  async estimateSlippage(params: {
    tokenIn: string;
    tokenOut: string;
    amount: string;
    slippageToleranceBps?: number;
  }): Promise<SlippageEstimate> {
    const tokenIn = await this.tokenResolver.resolve(params.tokenIn);
    const tokenOut = await this.tokenResolver.resolve(params.tokenOut);
    const pair = await this.findPairForTokens(tokenIn.packageHash, tokenOut.packageHash);
    if (!pair) throw new Error(`No liquidity pool found for ${tokenIn.symbol}/${tokenOut.symbol}`);

    const [reserveIn, reserveOut, decimalsIn, decimalsOut] = this.orientReserves(
      pair, tokenIn.packageHash, tokenIn.decimals, tokenOut.decimals,
    );

    return estimateSlippageHelper(
      reserveIn, reserveOut, params.amount, decimalsIn, decimalsOut,
      params.slippageToleranceBps ?? DEFAULT_SLIPPAGE_BPS,
    );
  }

  /**
   * Compute optimal token B amount for adding liquidity given a token A amount.
   */
  async getOptimalLiquidityAmounts(params: {
    tokenA: string;
    tokenB: string;
    amountA: string;
  }): Promise<OptimalLiquidityResult> {
    const tokenA = await this.tokenResolver.resolve(params.tokenA);
    const tokenB = await this.tokenResolver.resolve(params.tokenB);
    const pair = await this.findPairForTokens(tokenA.packageHash, tokenB.packageHash);
    if (!pair) {
      return {
        amountA: params.amountA,
        amountB: '0',
        estimatedPoolSharePct: '100.00',
        isNewPool: true,
      };
    }

    const [reserveA, reserveB] = this.orientReserves(
      pair, tokenA.packageHash, tokenA.decimals, tokenB.decimals,
    );

    // Fetch LP supply from positions API (approximate from pair data)
    const positions = await this.liquidityApi.getPositions('');
    const matchingPos = positions.find(
      p => p.pair_contract_package_hash === pair.contractPackageHash,
    );
    const lpSupply = matchingPos?.pair_lp_tokens_total_supply ?? '1000000000';

    return computeOptimalHelper(
      reserveA, reserveB, params.amountA,
      tokenA.decimals, tokenB.decimals, lpSupply,
    );
  }

  /**
   * Comprehensive trade analysis combining price impact, slippage estimation, and recommendation.
   */
  async analyzeTrade(params: {
    tokenIn: string;
    tokenOut: string;
    amount: string;
    slippageToleranceBps?: number;
  }): Promise<TradeAnalysis> {
    const tokenIn = await this.tokenResolver.resolve(params.tokenIn);
    const tokenOut = await this.tokenResolver.resolve(params.tokenOut);
    const pair = await this.findPairForTokens(tokenIn.packageHash, tokenOut.packageHash);
    if (!pair) throw new Error(`No liquidity pool found for ${tokenIn.symbol}/${tokenOut.symbol}`);

    const [reserveIn, reserveOut, decimalsIn, decimalsOut] = this.orientReserves(
      pair, tokenIn.packageHash, tokenIn.decimals, tokenOut.decimals,
    );

    return analyzeTradeHelper(
      reserveIn, reserveOut, params.amount, decimalsIn, decimalsOut,
      params.slippageToleranceBps ?? DEFAULT_SLIPPAGE_BPS,
    );
  }

  // --- Internal helpers for analysis ---

  private async findPairForTokens(hashA: string, hashB: string): Promise<Pair | null> {
    const wcsprHash = this.networkConfig.wcsprPackageHash;
    // Resolve CSPR to WCSPR for pair lookup
    const resolvedA = hashA === 'cspr' ? wcsprHash : hashA;
    const resolvedB = hashB === 'cspr' ? wcsprHash : hashB;

    const pairs = await this.pairsApi.getPairs({ pageSize: 100 });
    const normalise = (h: string) => h.replace('hash-', '').toLowerCase();
    return pairs.data.find(p => {
      const t0 = normalise(p.token0.packageHash);
      const t1 = normalise(p.token1.packageHash);
      const a = normalise(resolvedA);
      const b = normalise(resolvedB);
      return (t0 === a && t1 === b) || (t0 === b && t1 === a);
    }) ?? null;
  }

  private orientReserves(
    pair: Pair,
    tokenInHash: string,
    decimalsIn: number,
    decimalsOut: number,
  ): [string, string, number, number] {
    const normalise = (h: string) => h.replace('hash-', '').toLowerCase();
    const wcsprHash = normalise(this.networkConfig.wcsprPackageHash);
    const inHash = tokenInHash === 'cspr' ? wcsprHash : normalise(tokenInHash);

    if (normalise(pair.token0.packageHash) === inHash) {
      return [pair.reserve0, pair.reserve1, decimalsIn, decimalsOut];
    }
    return [pair.reserve1, pair.reserve0, decimalsIn, decimalsOut];
  }

  // --- Account Data ---

  async getLiquidityPositions(publicKey: string, currency?: string): Promise<LiquidityPosition[]> {
    const currencyId = currency ? await this.currencyResolver.resolveToId(currency) : undefined;
    const raw = await this.liquidityApi.getPositions(publicKey, currencyId);
    return raw.map(mapLiquidityPosition);
  }

  async getImpermanentLoss(publicKey: string, pairHash: string): Promise<ImpermanentLoss> {
    const raw = await this.liquidityApi.getImpermanentLoss(publicKey, pairHash);
    return {
      pairContractPackageHash: raw.pair_contract_package_hash,
      value: raw.value,
      timestamp: raw.timestamp,
    };
  }

  /**
   * Get CEP-18 fungible token balances for an account.
   * Returns all tokens held by the account, or filters to a specific token if `tokenIdentifier`
   * matches by symbol, name, or contract package hash. Native CSPR is not included.
   */
  async getTokenBalance(publicKey: string, tokenIdentifier?: string): Promise<TokenBalance[]> {
    const ownerships = await this.tokensApi.getAccountTokenOwnership(publicKey);
    const balances = ownerships.map(mapTokenBalance);

    if (!tokenIdentifier) return balances;

    const needle = tokenIdentifier.toLowerCase().replace(/^hash-/, '');
    return balances.filter(b =>
      b.symbol.toLowerCase() === needle ||
      b.name.toLowerCase() === needle ||
      b.contractPackageHash.replace(/^hash-/, '').toLowerCase() === needle,
    );
  }

  /**
   * Get the native CSPR balance for an account via the Casper node RPC.
   * Uses query_balance with main_purse_under_public_key identifier.
   *
   * @param publicKey - Account public key (hex, with algorithm prefix e.g. "01..." or "02...")
   */
  async getNativeCsprBalance(publicKey: string): Promise<NativeCsprBalance> {
    const pubKey = PublicKey.fromHex(publicKey);
    const purseIdentifier = PurseIdentifier.fromPublicKey(pubKey);
    const handler = new HttpHandler(this.networkConfig.nodeRpcUrl);
    const rpcClient = new RpcClient(handler);
    const result = await rpcClient.queryLatestBalance(purseIdentifier);
    const balanceMotes = result.balance.getValue().toString();
    const balanceCspr = (Number(balanceMotes) / 1_000_000_000).toFixed(9).replace(/\.?0+$/, '');
    return { publicKey, balanceMotes, balanceCspr };
  }

  async getSwapHistory(opts?: SwapHistoryQuery) {
    const accountHash = opts?.publicKey
      ? PublicKey.fromHex(opts.publicKey).accountHash().toHex()
      : undefined;
    return this.swapsApi.getSwaps({
      senderAccountHash: accountHash,
      pairContractPackageHash: opts?.pairContractPackageHash,
      page: opts?.page,
      pageSize: opts?.pageSize,
      orderBy: opts?.orderBy,
      orderDirection: opts?.orderDirection,
    });
  }

  /**
   * Get OHLCV (candlestick) price history for a specific trading pair.
   *
   * Aggregates swap events from the CSPR.trade API into OHLCV candles.
   * Returns candles in chronological order (oldest first).
   *
   * @param pairContractPackageHash - The pair's contract package hash
   * @param interval - Candle interval: '1h', '4h', or '1d' (default '1h')
   * @param limit - Number of candles to return (default 24, max 200)
   */
  async getPairPriceHistory(
    pairContractPackageHash: string,
    interval: PriceHistoryInterval = '1h',
    limit = 24,
  ): Promise<OHLCVCandle[]> {
    // Page backwards from the newest swap until the requested window is covered.
    // Busy pairs (WCSPR/sCSPR) do 200+ swaps a day, so one page only ever filled a
    // single 1d candle; ascending order returned the pair's first-ever swaps.
    // The aggregator needs chronological order for open/close, so sort after.
    type RawSwapRow = {
      timestamp: string;
      amount0_in: string | null;
      amount0_out: string | null;
      amount1_in: string | null;
      amount1_out: string | null;
      decimals0: number;
      decimals1: number;
    };
    const PAGE_SIZE = 200;
    const MAX_PAGES = 5;
    const intervalMs = { '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 }[interval];
    const rawSwaps: RawSwapRow[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await this.swapsApi.getSwaps({
        pairContractPackageHash,
        page,
        pageSize: PAGE_SIZE,
        orderBy: 'timestamp',
        orderDirection: 'desc',
      });
      const rows = ((result as { data?: unknown[] }).data ?? []) as RawSwapRow[];
      rawSwaps.push(...rows);
      if (rows.length < PAGE_SIZE) break;
      const newest = Date.parse(rawSwaps[0].timestamp);
      const oldest = Date.parse(rows[rows.length - 1].timestamp);
      if (newest - oldest >= limit * intervalMs) break;
    }

    const swaps: RawSwap[] = rawSwaps.map((s) => ({
      timestamp: s.timestamp,
      amount0In: s.amount0_in,
      amount0Out: s.amount0_out,
      amount1In: s.amount1_in,
      amount1Out: s.amount1_out,
      decimals0: s.decimals0,
      decimals1: s.decimals1,
    }));

    swaps.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return aggregateOHLCV(swaps, interval, limit);
  }

  /**
   * Get OHLCV (candlestick) price history for a token by symbol, name, or hash.
   * Resolves the token to its primary trading pair (largest reserve pool) and
   * returns price history denominated in the paired token.
   *
   * @param token - Token symbol (e.g. "sCSPR"), name, or contract package hash
   * @param interval - Candle interval: '1h', '4h', or '1d' (default '1h')
   * @param limit - Number of candles to return (default 24, max 200)
   */
  async getTokenPriceHistory(
    token: string,
    interval: PriceHistoryInterval = '1h',
    limit = 24,
  ): Promise<{ pairContractPackageHash: string; candles: OHLCVCandle[] }> {
    // Resolve token hash. Native CSPR trades through WCSPR pools.
    const resolvedToken = await this.tokenResolver.resolve(token);
    const norm = (h: string) => h.replace(/^hash-/, '').toLowerCase();
    const normalizedHash = norm(
      resolvedToken.id === CSPR_TOKEN_ID ? this.networkConfig.wcsprPackageHash : resolvedToken.packageHash,
    );

    // Find all pairs containing this token — fetch first page sorted by reserve0 desc.
    // PairsApi.getPairs returns mapped Pair objects (camelCase), not raw API rows.
    const pairs = await this.pairsApi.getPairs({
      pageSize: 50,
      orderBy: 'reserve0',
      orderDirection: 'desc',
    });

    const tokenPairs = pairs.data.filter(
      (p) => norm(p.token0.packageHash) === normalizedHash || norm(p.token1.packageHash) === normalizedHash,
    );

    if (tokenPairs.length === 0) {
      throw new Error(`No trading pairs found for token: ${token}`);
    }

    // Primary pair = deepest pool for THIS token: compare the token's own-side
    // reserve (same token, same decimals), not reserve0, which mixes units across
    // pairs and picked an obscure CSPR pair over WCSPR/sCSPR.
    const ownReserve = (p: (typeof tokenPairs)[number]): bigint => {
      try {
        return BigInt(norm(p.token0.packageHash) === normalizedHash ? p.reserve0 : p.reserve1);
      } catch {
        return 0n;
      }
    };
    const primaryPair = [...tokenPairs].sort((a, b) => {
      const ra = ownReserve(a);
      const rb = ownReserve(b);
      return rb > ra ? 1 : rb < ra ? -1 : 0;
    })[0];
    const pairHash = primaryPair.contractPackageHash;

    const candles = await this.getPairPriceHistory(pairHash, interval, limit);

    // If the token is token1 (not token0), invert prices so user gets token0-per-token1
    // For example, if token is sCSPR and pair is WCSPR/sCSPR (token0=WCSPR, token1=sCSPR),
    // the raw candles give sCSPR-per-WCSPR. For the sCSPR user, it's more natural to see
    // WCSPR-per-sCSPR. We leave it as-is and document the orientation.
    return { pairContractPackageHash: pairHash, candles };
  }

  async getPortfolioValue(publicKey: string, currency?: string): Promise<PortfolioValue> {
    const positions = await this.getLiquidityPositions(publicKey, currency);

    // Fetch CSPR/USD rate (currency_id=1 = USD) — best-effort, null if unavailable
    let usdPerCspr: number | null = null;
    try {
      const rateData = await this.ratesApi.getCsprRate(1) as { price?: number; rate?: number } | null;
      if (rateData) {
        usdPerCspr = rateData.price ?? rateData.rate ?? null;
      }
    } catch {
      // rate fetch is best-effort
    }

    const wcsprHash = this.networkConfig.wcsprPackageHash.replace('hash-', '').toLowerCase();
    let totalCsprMotes = 0n;

    const pricedPositions: PortfolioValue['positions'] = [];
    const unpricedPositions: PortfolioValue['positions'] = [];

    for (const p of positions) {
      const decimals0 = p.pair.decimals0;
      const decimals1 = p.pair.decimals1;
      const amt0 = BigInt(p.estimatedToken0Amount);
      const amt1 = BigInt(p.estimatedToken1Amount);

      const fmt = (raw: bigint, decimals: number) =>
        (Number(raw) / Math.pow(10, decimals)).toFixed(6);

      const posDetail = {
        pairContractPackageHash: p.pairContractPackageHash,
        token0Symbol: p.pair.token0Symbol,
        token1Symbol: p.pair.token1Symbol,
        token0Amount: p.estimatedToken0Amount,
        token1Amount: p.estimatedToken1Amount,
        token0AmountFormatted: fmt(amt0, decimals0),
        token1AmountFormatted: fmt(amt1, decimals1),
        poolShare: p.poolShare,
      };

      const isToken0Cspr = p.pair.token0PackageHash.replace('hash-', '').toLowerCase() === wcsprHash;
      const isToken1Cspr = p.pair.token1PackageHash.replace('hash-', '').toLowerCase() === wcsprHash;

      if (isToken0Cspr) {
        totalCsprMotes += amt0 * 2n;
        pricedPositions.push(posDetail);
      } else if (isToken1Cspr) {
        totalCsprMotes += amt1 * 2n;
        pricedPositions.push(posDetail);
      } else {
        unpricedPositions.push(posDetail);
      }
    }

    const csprDecimals = 9;
    const totalCsprValue = (Number(totalCsprMotes) / Math.pow(10, csprDecimals)).toFixed(6);
    const totalUsdValue = usdPerCspr !== null
      ? (parseFloat(totalCsprValue) * usdPerCspr).toFixed(2)
      : null;

    return { positions: pricedPositions, unpricedPositions, totalCsprValue, totalUsdValue };
  }

  async getPositionStatus(publicKey: string, pairContractPackageHash?: string): Promise<PositionStatus[]> {
    const positions = await this.getLiquidityPositions(publicKey);
    const filtered = pairContractPackageHash
      ? positions.filter(p => p.pairContractPackageHash === pairContractPackageHash)
      : positions;

    const fmt = (raw: bigint, decimals: number) =>
      (Number(raw) / Math.pow(10, decimals)).toFixed(6);

    return Promise.all(filtered.map(async p => {
      let ilValue = '0';
      let ilTimestamp = '';
      try {
        const il = await this.liquidityApi.getImpermanentLoss(publicKey, p.pairContractPackageHash);
        ilValue = il.value ?? '0';
        ilTimestamp = il.timestamp ?? '';
      } catch {
        // IL not available for this position
      }
      return {
        pairContractPackageHash: p.pairContractPackageHash,
        token0Symbol: p.pair.token0Symbol,
        token1Symbol: p.pair.token1Symbol,
        impermanentLossValue: ilValue,
        impermanentLossTimestamp: ilTimestamp,
        currentToken0Amount: p.estimatedToken0Amount,
        currentToken1Amount: p.estimatedToken1Amount,
        currentToken0AmountFormatted: fmt(BigInt(p.estimatedToken0Amount), p.pair.decimals0),
        currentToken1AmountFormatted: fmt(BigInt(p.estimatedToken1Amount), p.pair.decimals1),
        poolShare: p.poolShare,
      };
    }));
  }

  /** @deprecated Use getPositionStatus instead — this function does not compute PnL */
  async getUnrealizedPnL(publicKey: string, pairContractPackageHash?: string): Promise<UnrealizedPnL[]> {
    return this.getPositionStatus(publicKey, pairContractPackageHash);
  }

  // --- Transaction Building ---

  async buildSwap(params: SwapParams): Promise<TransactionBundle> {
    const tokenIn = await this.tokenResolver.resolve(params.tokenIn);
    const tokenOut = await this.tokenResolver.resolve(params.tokenOut);

    // Fetch fresh quote
    const quote = await this.getQuote({
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      amount: params.amount,
      type: params.type,
    });

    const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const deadlineMinutes = params.deadlineMinutes ?? DEFAULT_DEADLINE_MINUTES;
    const deadline = Date.now() + deadlineMinutes * 60 * 1000;

    const isFirstTokenNative = tokenIn.id === CSPR_TOKEN_ID;
    const isSecondTokenNative = tokenOut.id === CSPR_TOKEN_ID;

    const amountOutMin = calculateMinWithSlippage(quote.amountOut, slippageBps);
    const amountInMax = calculateMaxWithSlippage(quote.amountIn, slippageBps);

    const accountHash = PublicKey.fromHex(params.senderPublicKey).accountHash().toPrefixedString();

    const path = quote.path.map(h => h.startsWith('hash-') ? h : `hash-${h}`);

    const entryPoint = getSwapEntryPoint(isFirstTokenNative, isSecondTokenNative, params.type);

    const innerArgs = buildSwapInnerArgs({
      isFirstTokenNative,
      isSecondTokenNative,
      quoteType: params.type,
      path,
      accountHash,
      deadline,
      amountIn: quote.amountIn,
      amountOut: quote.amountOut,
      amountInMax,
      amountOutMin,
    });

    const attachedValue = getSwapAttachedValue({
      isFirstTokenNative,
      quoteType: params.type,
      amountIn: quote.amountIn,
      amountInMax,
    });

    const isBothNotNative = !isFirstTokenNative && !isSecondTokenNative;
    const gasCost = isBothNotNative ? GAS_COSTS.swapTokenForToken : GAS_COSTS.swapCsprForToken;

    const proxyArgs = buildProxyWasmArgs({
      routerPackageHash: this.networkConfig.routerPackageHash.replace('hash-', ''),
      entryPoint,
      innerArgs,
      attachedValue,
    });
    const wasmBinary = await getProxyCallerWasm();
    const transaction = buildWasmTransaction({
      publicKey: params.senderPublicKey,
      paymentAmount: gasCost.toString(),
      wasmBinary,
      runtimeArgs: proxyArgs,
      networkConfig: this.networkConfig,
    });

    const warnings = buildWarnings(quote.priceImpact, slippageBps);

    // Build approval transaction for non-CSPR input tokens.
    // When CSPR is the input, the router handles wrapping internally — no approval needed.
    const approvals: TransactionBundle[] = [];
    if (!isFirstTokenNative) {
      const approvalAmount = params.tokenInBalance ?? quote.amountIn;
      const approval = await this.buildApproval({
        tokenContractPackageHash: tokenIn.packageHash,
        spenderPackageHash: this.networkConfig.routerPackageHash,
        amount: approvalAmount,
        senderPublicKey: params.senderPublicKey,
      });
      approval.summary = params.tokenInBalance
        ? `Approve ${tokenIn.symbol} for router (full balance — one-time)`
        : `Approve ${tokenIn.symbol} for router (swap amount only)`;
      approvals.push(approval);
    }

    const slippagePct = (slippageBps / 100).toFixed(2);
    const summary = [
      `Swap ${quote.amountInFormatted} ${tokenIn.symbol} for ~${quote.amountOutFormatted} ${tokenOut.symbol}`,
      `Route: ${quote.pathSymbols.join(' → ')}`,
      `Price impact: ${quote.priceImpact}%`,
      `Max slippage: ${slippagePct}%`,
      `Deadline: ${deadlineMinutes} minutes`,
      `Estimated gas: ${Number(gasCost) / 1_000_000_000} CSPR`,
    ].join('\n');

    return {
      transactionJson: JSON.stringify(transaction.toJSON()),
      summary,
      estimatedGasCost: `${Number(gasCost) / 1_000_000_000} CSPR`,
      approvalsRequired: approvals.length > 0 ? approvals : undefined,
      warnings,
    };
  }

  async buildApproval(params: ApprovalParams): Promise<TransactionBundle> {
    const spender = params.spenderPackageHash || this.networkConfig.routerPackageHash;
    const args = buildApproveArgs({
      spenderPackageHash: spender,
      amount: params.amount,
    });

    const transaction = buildContractCallTransaction({
      publicKey: params.senderPublicKey,
      paymentAmount: GAS_COSTS.approve.toString(),
      contractPackageHash: params.tokenContractPackageHash,
      entryPoint: 'approve',
      runtimeArgs: args,
      networkConfig: this.networkConfig,
    });

    return {
      transactionJson: JSON.stringify(transaction.toJSON()),
      summary: `Approve token spending for ${params.tokenContractPackageHash.slice(0, 16)}...`,
      estimatedGasCost: `${Number(GAS_COSTS.approve) / 1_000_000_000} CSPR`,
      warnings: [],
    };
  }

  async buildAddLiquidity(params: AddLiquidityParams): Promise<TransactionBundle> {
    const tokenA = await this.tokenResolver.resolve(params.tokenA);
    const tokenB = await this.tokenResolver.resolve(params.tokenB);

    const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const deadlineMinutes = params.deadlineMinutes ?? DEFAULT_DEADLINE_MINUTES;
    const deadline = Date.now() + deadlineMinutes * 60 * 1000;

    const isCSPRPair = tokenA.id === CSPR_TOKEN_ID || tokenB.id === CSPR_TOKEN_ID;
    const rawAmountA = toRawAmount(params.amountA, tokenA.decimals);
    const rawAmountB = toRawAmount(params.amountB, tokenB.decimals);
    const accountHash = PublicKey.fromHex(params.senderPublicKey).accountHash().toPrefixedString();

    let innerArgs;
    let entryPoint: string;
    let attachedValue = '0';

    if (isCSPRPair) {
      const csprToken = tokenA.id === CSPR_TOKEN_ID ? tokenA : tokenB;
      const otherToken = tokenA.id === CSPR_TOKEN_ID ? tokenB : tokenA;
      const motesAmount = tokenA.id === CSPR_TOKEN_ID ? rawAmountA : rawAmountB;
      const tokenAmount = tokenA.id === CSPR_TOKEN_ID ? rawAmountB : rawAmountA;

      innerArgs = buildAddLiquidityInnerArgs({
        isCSPRPair: true,
        tokenHash: otherToken.packageHash,
        amountTokenDesired: tokenAmount,
        amountTokenMin: calculateMinWithSlippage(tokenAmount, slippageBps),
        amountCSPRMin: calculateMinWithSlippage(motesAmount, slippageBps),
        accountHash,
        deadline,
      });
      entryPoint = 'add_liquidity_cspr';
      attachedValue = motesAmount;
    } else {
      // Sort tokens by package hash for consistency
      const [sortedA, sortedB, sortedAmountA, sortedAmountB] =
        tokenA.packageHash < tokenB.packageHash
          ? [tokenA, tokenB, rawAmountA, rawAmountB]
          : [tokenB, tokenA, rawAmountB, rawAmountA];

      innerArgs = buildAddLiquidityInnerArgs({
        isCSPRPair: false,
        tokenAHash: sortedA.packageHash,
        tokenBHash: sortedB.packageHash,
        amountADesired: sortedAmountA,
        amountBDesired: sortedAmountB,
        amountAMin: calculateMinWithSlippage(sortedAmountA, slippageBps),
        amountBMin: calculateMinWithSlippage(sortedAmountB, slippageBps),
        accountHash,
        deadline,
      });
      entryPoint = 'add_liquidity';
    }

    // Use higher gas for potentially new pools
    const gasCost = GAS_COSTS.addLiquidity; // caller can override if new pool

    const proxyArgs = buildProxyWasmArgs({
      routerPackageHash: this.networkConfig.routerPackageHash.replace('hash-', ''),
      entryPoint,
      innerArgs,
      attachedValue,
    });
    const wasmBinary = await getProxyCallerWasm();
    const transaction = buildWasmTransaction({
      publicKey: params.senderPublicKey,
      paymentAmount: gasCost.toString(),
      wasmBinary,
      runtimeArgs: proxyArgs,
      networkConfig: this.networkConfig,
    });

    // Build approval transactions for non-CSPR tokens.
    // When CSPR is one side, the router handles wrapping internally — no approval needed for that side.
    const tokenBalances = [params.tokenABalance, params.tokenBBalance];
    const rawAmounts = [rawAmountA, rawAmountB];
    const approvals: TransactionBundle[] = [];
    for (let i = 0; i < 2; i++) {
      const token = [tokenA, tokenB][i];
      if (token.id === CSPR_TOKEN_ID) continue; // Router handles CSPR wrapping
      const approvalAmount = tokenBalances[i] ?? rawAmounts[i];
      const approval = await this.buildApproval({
        tokenContractPackageHash: token.packageHash,
        spenderPackageHash: this.networkConfig.routerPackageHash,
        amount: approvalAmount,
        senderPublicKey: params.senderPublicKey,
      });
      approval.summary = tokenBalances[i]
        ? `Approve ${token.symbol} for router (full balance — one-time)`
        : `Approve ${token.symbol} for router (liquidity amount only)`;
      approvals.push(approval);
    }

    const summary = [
      `Add liquidity: ${params.amountA} ${tokenA.symbol} + ${params.amountB} ${tokenB.symbol}`,
      `Slippage tolerance: ${(slippageBps / 100).toFixed(2)}%`,
      `Deadline: ${deadlineMinutes} minutes`,
      `Estimated gas: ${Number(gasCost) / 1_000_000_000} CSPR`,
    ].join('\n');

    return {
      transactionJson: JSON.stringify(transaction.toJSON()),
      summary,
      estimatedGasCost: `${Number(gasCost) / 1_000_000_000} CSPR`,
      approvalsRequired: approvals.length > 0 ? approvals : undefined,
      warnings: [],
    };
  }

  async buildRemoveLiquidity(params: RemoveLiquidityParams): Promise<TransactionBundle> {
    // Fetch user's position to get LP balance and pair info
    const positions = await this.liquidityApi.getPositions(params.senderPublicKey);
    const position = positions.find(
      p => p.pair_contract_package_hash === params.pairContractPackageHash,
    );
    if (!position) {
      throw new Error(`No liquidity position found for pair ${params.pairContractPackageHash}`);
    }

    const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const deadlineMinutes = params.deadlineMinutes ?? DEFAULT_DEADLINE_MINUTES;
    const deadline = Date.now() + deadlineMinutes * 60 * 1000;
    const accountHash = PublicKey.fromHex(params.senderPublicKey).accountHash().toPrefixedString();

    // Calculate LP amount to burn
    const lpBalance = BigInt(position.lp_token_balance);
    const lpToBurn = (lpBalance * BigInt(params.percentage)) / 100n;
    const lpTotalSupply = BigInt(position.pair_lp_tokens_total_supply);

    // Estimate token amounts
    const reserve0 = BigInt(position.pair.reserve0);
    const reserve1 = BigInt(position.pair.reserve1);
    const estAmount0 = (lpToBurn * reserve0 / lpTotalSupply).toString();
    const estAmount1 = (lpToBurn * reserve1 / lpTotalSupply).toString();

    const wcsprHash = this.networkConfig.wcsprPackageHash.replace('hash-', '');
    const isCSPRPair =
      position.pair.token0_contract_package_hash.replace('hash-', '') === wcsprHash ||
      position.pair.token1_contract_package_hash.replace('hash-', '') === wcsprHash;

    let innerArgs;
    let entryPoint: string;

    if (isCSPRPair) {
      const isToken0CSPR = position.pair.token0_contract_package_hash.replace('hash-', '') === wcsprHash;
      innerArgs = buildRemoveLiquidityInnerArgs({
        isCSPRPair: true,
        tokenHash: isToken0CSPR ? position.pair.token1_contract_package_hash : position.pair.token0_contract_package_hash,
        liquidity: lpToBurn.toString(),
        amountTokenMin: calculateMinWithSlippage(isToken0CSPR ? estAmount1 : estAmount0, slippageBps),
        amountCSPRMin: calculateMinWithSlippage(isToken0CSPR ? estAmount0 : estAmount1, slippageBps),
        accountHash,
        deadline,
      });
      entryPoint = 'remove_liquidity_cspr';
    } else {
      innerArgs = buildRemoveLiquidityInnerArgs({
        isCSPRPair: false,
        tokenAHash: position.pair.token0_contract_package_hash,
        tokenBHash: position.pair.token1_contract_package_hash,
        liquidity: lpToBurn.toString(),
        amountAMin: calculateMinWithSlippage(estAmount0, slippageBps),
        amountBMin: calculateMinWithSlippage(estAmount1, slippageBps),
        accountHash,
        deadline,
      });
      entryPoint = 'remove_liquidity';
    }

    const proxyArgs = buildProxyWasmArgs({
      routerPackageHash: this.networkConfig.routerPackageHash.replace('hash-', ''),
      entryPoint,
      innerArgs,
      attachedValue: '0',
    });
    const wasmBinary = await getProxyCallerWasm();
    const transaction = buildWasmTransaction({
      publicKey: params.senderPublicKey,
      paymentAmount: GAS_COSTS.removeLiquidity.toString(),
      wasmBinary,
      runtimeArgs: proxyArgs,
      networkConfig: this.networkConfig,
    });

    const summary = [
      `Remove ${params.percentage}% liquidity from pair ${params.pairContractPackageHash.slice(0, 16)}...`,
      `LP tokens to burn: ${lpToBurn.toString()}`,
      `Estimated gas: ${Number(GAS_COSTS.removeLiquidity) / 1_000_000_000} CSPR`,
    ].join('\n');

    return {
      transactionJson: JSON.stringify(transaction.toJSON()),
      summary,
      estimatedGasCost: `${Number(GAS_COSTS.removeLiquidity) / 1_000_000_000} CSPR`,
      warnings: [],
    };
  }

  // --- Transaction Submission ---

  /** Submit a signed transaction to the Casper node RPC */
  async submitTransaction(signedTransactionJson: string): Promise<SubmitResult> {
    const handler = new HttpHandler(this.networkConfig.nodeRpcUrl);
    const rpcClient = new RpcClient(handler);
    const transaction = Transaction.fromJSON(JSON.parse(signedTransactionJson));
    const result = await rpcClient.putTransaction(transaction);
    return {
      transactionHash: result.transactionHash?.toHex() ?? '',
    };
  }

  /** @deprecated Use submitTransaction instead — all transactions now submit via node RPC */
  async submitTransactionDirect(signedTransactionJson: string): Promise<SubmitResult> {
    return this.submitTransaction(signedTransactionJson);
  }

  // --- Token Resolution ---

  async resolveToken(identifier: string): Promise<Token> {
    return this.tokenResolver.resolve(identifier);
  }
}

function mapTokenBalance(raw: FTTokenOwnershipApiResponse): TokenBalance {
  const meta = raw.contract_package?.metadata;
  const decimals = meta?.decimals ?? 0;
  return {
    contractPackageHash: raw.contract_package_hash,
    symbol: meta?.symbol ?? '',
    name: meta?.name ?? raw.contract_package?.name ?? '',
    decimals,
    balance: raw.balance,
    balanceFormatted: toFormattedAmount(raw.balance, decimals),
    iconUrl: raw.contract_package?.icon_url ?? null,
  };
}

function mapLiquidityPosition(raw: LiquidityPositionApiResponse): LiquidityPosition {
  const lpBalance = BigInt(raw.lp_token_balance);
  const totalSupply = BigInt(raw.pair_lp_tokens_total_supply);
  const reserve0 = BigInt(raw.pair.reserve0);
  const reserve1 = BigInt(raw.pair.reserve1);

  const poolShare = totalSupply > 0n
    ? ((lpBalance * 10000n) / totalSupply).toString()
    : '0';

  const estToken0 = totalSupply > 0n ? (lpBalance * reserve0 / totalSupply).toString() : '0';
  const estToken1 = totalSupply > 0n ? (lpBalance * reserve1 / totalSupply).toString() : '0';

  const meta0 = raw.pair.token0_contract_package?.metadata;
  const meta1 = raw.pair.token1_contract_package?.metadata;

  return {
    accountHash: raw.account_hash,
    pairContractPackageHash: raw.pair_contract_package_hash,
    lpTokenBalance: raw.lp_token_balance,
    lpTokenTotalSupply: raw.pair_lp_tokens_total_supply,
    pair: {
      token0Symbol: meta0?.symbol ?? '',
      token1Symbol: meta1?.symbol ?? '',
      token0PackageHash: raw.pair.token0_contract_package_hash,
      token1PackageHash: raw.pair.token1_contract_package_hash,
      reserve0: raw.pair.reserve0,
      reserve1: raw.pair.reserve1,
      decimals0: raw.pair.decimals0,
      decimals1: raw.pair.decimals1,
    },
    poolShare: (Number(poolShare) / 100).toFixed(2),
    estimatedToken0Amount: estToken0,
    estimatedToken1Amount: estToken1,
  };
}

function buildWarnings(priceImpact: string, slippageBps: number): string[] {
  const warnings: string[] = [];
  const impact = parseFloat(priceImpact);

  if (impact > PRICE_IMPACT_HIGH_THRESHOLD) {
    warnings.push(`HIGH PRICE IMPACT: ${priceImpact}% — you will lose a significant portion of your trade to price impact.`);
  } else if (impact > PRICE_IMPACT_WARNING_THRESHOLD) {
    warnings.push(`Price impact is ${priceImpact}% — consider trading a smaller amount.`);
  }

  if (slippageBps / 100 > SLIPPAGE_WARNING_THRESHOLD) {
    warnings.push(`High slippage tolerance: ${(slippageBps / 100).toFixed(2)}% — you may receive significantly less than quoted.`);
  }

  return warnings;
}
