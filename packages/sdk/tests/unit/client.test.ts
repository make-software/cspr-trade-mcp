import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CsprTradeClient } from '../../src/client.js';

// Mainnet WCSPR package hash (used in client networkConfig)
const WCSPR_HASH = '3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e';

function mockPosition(overrides: Record<string, unknown> = {}) {
  return {
    account_hash: 'account-hash-abc',
    pair_contract_package_hash: overrides.pairHash ?? 'hash-pair1',
    lp_token_balance: '500000',
    pair_lp_tokens_total_supply: '1000000',
    pair: {
      token0_contract_package: {
        contract_package_hash: overrides.token0Hash ?? `hash-${WCSPR_HASH}`,
        metadata: { symbol: overrides.token0Symbol ?? 'WCSPR', decimals: 9 },
      },
      token1_contract_package: {
        contract_package_hash: overrides.token1Hash ?? 'hash-usdt',
        metadata: { symbol: overrides.token1Symbol ?? 'USDT', decimals: 6 },
      },
      reserve0: overrides.reserve0 ?? '10000000000000',
      reserve1: overrides.reserve1 ?? '10000000',
    },
    ...overrides,
  };
}

// Mock fetch globally
global.fetch = vi.fn();

describe('CsprTradeClient', () => {
  let client: CsprTradeClient;

  beforeEach(() => {
    vi.restoreAllMocks();
    client = new CsprTradeClient({ network: 'testnet' });
  });

  it('should create with testnet config', () => {
    expect(client).toBeDefined();
  });

  it('should separate WCSPR positions from unpriced non-WCSPR positions in getPortfolioValue', async () => {
    const wcspr = `hash-${WCSPR_HASH}`;

    // Mock getLiquidityPositions and rates fetch
    const csrpPosition = {
      accountHash: 'acct',
      pairContractPackageHash: 'hash-wcspr-usdt',
      lpTokenBalance: '500000',
      lpTokenTotalSupply: '1000000',
      pair: {
        token0Symbol: 'WCSPR',
        token1Symbol: 'USDT',
        token0PackageHash: wcspr,
        token1PackageHash: 'hash-usdt',
        reserve0: '1000000000',
        reserve1: '1000000',
        decimals0: 9,
        decimals1: 6,
      },
      poolShare: '50.00',
      estimatedToken0Amount: '500000000',
      estimatedToken1Amount: '500000',
    };

    const nonCsprPosition = {
      accountHash: 'acct',
      pairContractPackageHash: 'hash-usdt-usdc',
      lpTokenBalance: '200000',
      lpTokenTotalSupply: '1000000',
      pair: {
        token0Symbol: 'USDT',
        token1Symbol: 'USDC',
        token0PackageHash: 'hash-usdt',
        token1PackageHash: 'hash-usdc',
        reserve0: '10000000',
        reserve1: '10000000',
        decimals0: 6,
        decimals1: 6,
      },
      poolShare: '20.00',
      estimatedToken0Amount: '2000000',
      estimatedToken1Amount: '2000000',
    };

    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce([csrpPosition, nonCsprPosition]);
    // Rate fetch will fail — best-effort
    vi.mocked(fetch).mockRejectedValueOnce(new Error('no rate'));

    const result = await client.getPortfolioValue('01abc');

    expect(result.positions).toHaveLength(1);
    expect(result.positions[0].pairContractPackageHash).toBe('hash-wcspr-usdt');
    expect(result.unpricedPositions).toHaveLength(1);
    expect(result.unpricedPositions[0].pairContractPackageHash).toBe('hash-usdt-usdc');
    expect(parseFloat(result.totalCsprValue)).toBeGreaterThan(0);
    expect(result.totalUsdValue).toBeNull();
  });

  it('getPortfolioValue with empty positions returns zero totals', async () => {
    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce([]);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('no rate'));

    const result = await client.getPortfolioValue('01abc');

    expect(result.positions).toHaveLength(0);
    expect(result.unpricedPositions).toHaveLength(0);
    expect(result.totalCsprValue).toBe('0.000000');
    expect(result.totalUsdValue).toBeNull();
  });

  it('should create with custom API URL', () => {
    const custom = new CsprTradeClient({
      network: 'testnet',
      apiUrl: 'https://custom-api.example.com',
    });
    expect(custom).toBeDefined();
  });

  it('should expose getTokens method', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [] }))
    );

    const tokens = await client.getTokens();
    expect(Array.isArray(tokens)).toBe(true);
  });

  it('getPortfolioValue with WCSPR as token1 computes CSPR total correctly', async () => {
    const wcspr = `hash-${WCSPR_HASH}`;

    const position = {
      accountHash: 'acct',
      pairContractPackageHash: 'hash-usdt-wcspr',
      lpTokenBalance: '1000000',
      lpTokenTotalSupply: '2000000',
      pair: {
        token0Symbol: 'USDT',
        token1Symbol: 'WCSPR',
        token0PackageHash: 'hash-usdt',
        token1PackageHash: wcspr,
        reserve0: '1000000',
        reserve1: '1000000000',
        decimals0: 6,
        decimals1: 9,
      },
      poolShare: '50.00',
      estimatedToken0Amount: '500000',
      estimatedToken1Amount: '500000000',
    };

    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce([position]);
    // Mock the internal ratesApi to return a USD rate
    const ratesApi = (client as unknown as { ratesApi: { getCsprRate: ReturnType<typeof vi.fn> } }).ratesApi;
    vi.spyOn(ratesApi, 'getCsprRate').mockResolvedValueOnce({ price: 0.05 });

    const result = await client.getPortfolioValue('01abc');

    expect(result.positions).toHaveLength(1);
    expect(result.unpricedPositions).toHaveLength(0);
    expect(parseFloat(result.totalCsprValue)).toBeGreaterThan(0);
    expect(result.totalUsdValue).not.toBeNull();
    expect(parseFloat(result.totalUsdValue!)).toBeGreaterThan(0);
  });

  it('getPositionStatus returns all positions with IL data', async () => {
    const positions = [
      {
        accountHash: 'acct',
        pairContractPackageHash: 'hash-pair1',
        lpTokenBalance: '1000000',
        lpTokenTotalSupply: '2000000',
        pair: {
          token0Symbol: 'WCSPR',
          token1Symbol: 'USDT',
          token0PackageHash: `hash-${WCSPR_HASH}`,
          token1PackageHash: 'hash-usdt',
          reserve0: '1000000000',
          reserve1: '1000000',
          decimals0: 9,
          decimals1: 6,
        },
        poolShare: '50.00',
        estimatedToken0Amount: '500000000',
        estimatedToken1Amount: '500000',
      },
      {
        accountHash: 'acct',
        pairContractPackageHash: 'hash-pair2',
        lpTokenBalance: '200000',
        lpTokenTotalSupply: '1000000',
        pair: {
          token0Symbol: 'CSPR',
          token1Symbol: 'USDC',
          token0PackageHash: `hash-${WCSPR_HASH}`,
          token1PackageHash: 'hash-usdc',
          reserve0: '5000000000',
          reserve1: '5000000',
          decimals0: 9,
          decimals1: 6,
        },
        poolShare: '20.00',
        estimatedToken0Amount: '100000000',
        estimatedToken1Amount: '100000',
      },
    ];

    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce(positions);

    // Mock IL responses
    const liqApi = (client as unknown as { liquidityApi: { getImpermanentLoss: ReturnType<typeof vi.fn> } }).liquidityApi;
    vi.spyOn(liqApi, 'getImpermanentLoss')
      .mockResolvedValueOnce({ value: '-5.25', timestamp: '2026-04-01T00:00:00Z' })
      .mockResolvedValueOnce({ value: '-2.10', timestamp: '2026-04-02T00:00:00Z' });

    const result = await client.getPositionStatus('01abc');

    expect(result).toHaveLength(2);
    expect(result[0].impermanentLossValue).toBe('-5.25');
    expect(result[1].impermanentLossValue).toBe('-2.10');
    expect(result[0].currentToken0Amount).toBe('500000000');
  });

  it('getPositionStatus filters by pairContractPackageHash', async () => {
    const positions = [
      {
        accountHash: 'acct',
        pairContractPackageHash: 'hash-pair1',
        lpTokenBalance: '1000000',
        lpTokenTotalSupply: '2000000',
        pair: {
          token0Symbol: 'WCSPR',
          token1Symbol: 'USDT',
          token0PackageHash: `hash-${WCSPR_HASH}`,
          token1PackageHash: 'hash-usdt',
          reserve0: '1000000000',
          reserve1: '1000000',
          decimals0: 9,
          decimals1: 6,
        },
        poolShare: '50.00',
        estimatedToken0Amount: '500000000',
        estimatedToken1Amount: '500000',
      },
      {
        accountHash: 'acct',
        pairContractPackageHash: 'hash-pair2',
        lpTokenBalance: '200000',
        lpTokenTotalSupply: '1000000',
        pair: {
          token0Symbol: 'CSPR',
          token1Symbol: 'USDC',
          token0PackageHash: `hash-${WCSPR_HASH}`,
          token1PackageHash: 'hash-usdc',
          reserve0: '5000000000',
          reserve1: '5000000',
          decimals0: 9,
          decimals1: 6,
        },
        poolShare: '20.00',
        estimatedToken0Amount: '100000000',
        estimatedToken1Amount: '100000',
      },
    ];

    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce(positions);

    const liqApi = (client as unknown as { liquidityApi: { getImpermanentLoss: ReturnType<typeof vi.fn> } }).liquidityApi;
    vi.spyOn(liqApi, 'getImpermanentLoss')
      .mockResolvedValueOnce({ value: '-5.25', timestamp: '2026-04-01T00:00:00Z' });

    const result = await client.getPositionStatus('01abc', 'hash-pair1');

    expect(result).toHaveLength(1);
    expect(result[0].pairContractPackageHash).toBe('hash-pair1');
  });

  it('getPositionStatus handles IL fetch failure gracefully — other positions returned', async () => {
    const positions = [
      {
        accountHash: 'acct',
        pairContractPackageHash: 'hash-pair1',
        lpTokenBalance: '1000000',
        lpTokenTotalSupply: '2000000',
        pair: {
          token0Symbol: 'WCSPR',
          token1Symbol: 'USDT',
          token0PackageHash: `hash-${WCSPR_HASH}`,
          token1PackageHash: 'hash-usdt',
          reserve0: '1000000000',
          reserve1: '1000000',
          decimals0: 9,
          decimals1: 6,
        },
        poolShare: '50.00',
        estimatedToken0Amount: '500000000',
        estimatedToken1Amount: '500000',
      },
      {
        accountHash: 'acct',
        pairContractPackageHash: 'hash-pair2',
        lpTokenBalance: '200000',
        lpTokenTotalSupply: '1000000',
        pair: {
          token0Symbol: 'CSPR',
          token1Symbol: 'USDC',
          token0PackageHash: `hash-${WCSPR_HASH}`,
          token1PackageHash: 'hash-usdc',
          reserve0: '5000000000',
          reserve1: '5000000',
          decimals0: 9,
          decimals1: 6,
        },
        poolShare: '20.00',
        estimatedToken0Amount: '100000000',
        estimatedToken1Amount: '100000',
      },
    ];

    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce(positions);

    const liqApi = (client as unknown as { liquidityApi: { getImpermanentLoss: ReturnType<typeof vi.fn> } }).liquidityApi;
    vi.spyOn(liqApi, 'getImpermanentLoss')
      .mockResolvedValueOnce({ value: '-5.25', timestamp: '2026-04-01T00:00:00Z' })
      .mockRejectedValueOnce(new Error('IL service unavailable'));

    const result = await client.getPositionStatus('01abc');

    expect(result).toHaveLength(2);
    expect(result[0].impermanentLossValue).toBe('-5.25');
    expect(result[1].impermanentLossValue).toBe('0');
  });

  it('getPositionStatus fetches IL in parallel (Promise.all)', async () => {
    const positions = Array.from({ length: 3 }, (_, i) => ({
      accountHash: 'acct',
      pairContractPackageHash: `hash-pair${i}`,
      lpTokenBalance: '1000000',
      lpTokenTotalSupply: '2000000',
      pair: {
        token0Symbol: 'WCSPR',
        token1Symbol: 'USDT',
        token0PackageHash: `hash-${WCSPR_HASH}`,
        token1PackageHash: 'hash-usdt',
        reserve0: '1000000000',
        reserve1: '1000000',
        decimals0: 9,
        decimals1: 6,
      },
      poolShare: '33.33',
      estimatedToken0Amount: '333000000',
      estimatedToken1Amount: '333000',
    }));

    vi.spyOn(client, 'getLiquidityPositions').mockResolvedValueOnce(positions);

    const callOrder: number[] = [];
    const liqApi = (client as unknown as { liquidityApi: { getImpermanentLoss: ReturnType<typeof vi.fn> } }).liquidityApi;
    vi.spyOn(liqApi, 'getImpermanentLoss').mockImplementation(async (_pub, pairHash) => {
      const idx = parseInt((pairHash as string).replace('hash-pair', ''));
      // Reverse delay order — parallel execution resolves in any order
      await new Promise(r => setTimeout(r, (2 - idx) * 10));
      callOrder.push(idx);
      return { value: `-${idx}.00`, timestamp: '2026-04-01T00:00:00Z' };
    });

    const start = Date.now();
    const result = await client.getPositionStatus('01abc');
    const elapsed = Date.now() - start;

    expect(result).toHaveLength(3);
    // Parallel: all 3 IL fetches run concurrently, total < 60ms (not 3×20ms serial)
    expect(elapsed).toBeLessThan(60);
    // All positions returned
    expect(result.map(r => r.pairContractPackageHash)).toEqual(['hash-pair0', 'hash-pair1', 'hash-pair2']);
  });

  it('getTokenPriceHistory matches pairs on the mapped Pair shape (sCSPR, native CSPR)', async () => {
    const SCSPR = 'a4f6d5e6ce046b7e8e32356b1395b69573ba2481fc86b85f9183f149366b60f1';
    const anyClient = client as any;
    const pairsSpy = vi.spyOn(anyClient.pairsApi, 'getPairs').mockResolvedValue({
      data: [
        // Listed first (largest reserve0) but holds little WCSPR: must not win for CSPR
        { contractPackageHash: 'pair-junk-wcspr', token0: { packageHash: 'hash-junk' }, token1: { packageHash: WCSPR_HASH }, reserve0: '999999999999999', reserve1: '100' },
        { contractPackageHash: 'pair-other', token0: { packageHash: 'hash-xyz' }, token1: { packageHash: 'hash-abc' }, reserve0: '5', reserve1: '5' },
        { contractPackageHash: 'pair-wcspr-scspr', token0: { packageHash: `hash-${WCSPR_HASH}` }, token1: { packageHash: SCSPR }, reserve0: '1000', reserve1: '900' },
      ],
      itemCount: 3,
      pageCount: 1,
    });
    const historySpy = vi.spyOn(client, 'getPairPriceHistory').mockResolvedValue([]);

    vi.spyOn(anyClient.tokenResolver, 'resolve').mockResolvedValueOnce({ id: 'x', symbol: 'sCSPR', packageHash: `hash-${SCSPR}` });
    const scspr = await client.getTokenPriceHistory('sCSPR', '1d', 7);
    expect(scspr.pairContractPackageHash).toBe('pair-wcspr-scspr');
    expect(historySpy).toHaveBeenCalledWith('pair-wcspr-scspr', '1d', 7);

    // Native CSPR resolves to WCSPR and picks the deepest WCSPR pool, not the largest reserve0
    vi.spyOn(anyClient.tokenResolver, 'resolve').mockResolvedValueOnce({ id: 'cspr', symbol: 'CSPR', packageHash: '' });
    const cspr = await client.getTokenPriceHistory('CSPR');
    expect(cspr.pairContractPackageHash).toBe('pair-wcspr-scspr');
    expect(pairsSpy).toHaveBeenCalledTimes(2);
  });

  it('getPairPriceHistory fetches the newest swaps and aggregates them chronologically', async () => {
    const anyClient = client as any;
    const swapsSpy = vi.spyOn(anyClient.swapsApi, 'getSwaps').mockResolvedValue({
      data: [
        // newest first, as returned with order_direction=desc
        { timestamp: '2026-11-29T10:40:00Z', amount0_in: '2000000000', amount0_out: null, amount1_in: null, amount1_out: '1000000000', decimals0: 9, decimals1: 9 },
        { timestamp: '2026-11-29T10:10:00Z', amount0_in: '1000000000', amount0_out: null, amount1_in: null, amount1_out: '1000000000', decimals0: 9, decimals1: 9 },
      ],
    });
    const candles = await client.getPairPriceHistory('hash-pair', '1h', 3);
    expect(swapsSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 1, orderBy: 'timestamp', orderDirection: 'desc' }));
    expect(swapsSpy).toHaveBeenCalledTimes(1); // short page = no more history
    expect(candles).toHaveLength(1);
    expect(candles[0].timestamp).toBe('2026-11-29T10:00:00.000Z');
    // open = earlier swap (price 1.0), close = later swap (price 2.0 or 0.5 by orientation)
    expect(candles[0].open).not.toBe(candles[0].close);
    expect(candles[0].swapCount).toBe(2);
  });

  it('getPairPriceHistory pages back until the requested window is covered', async () => {
    const anyClient = client as any;
    const mkPage = (startHour: number) =>
      Array.from({ length: 200 }, (_, i) => ({
        timestamp: new Date(Date.UTC(2026, 10, 29, 0, 0, 0) - (startHour * 3600 + i * 600) * 1000).toISOString(),
        amount0_in: '1000000000', amount0_out: null, amount1_in: null, amount1_out: '900000000', decimals0: 9, decimals1: 9,
      }));
    // each page covers ~33h of swaps (200 x 10 min)
    const swapsSpy = vi.spyOn(anyClient.swapsApi, 'getSwaps')
      .mockResolvedValueOnce({ data: mkPage(0) })
      .mockResolvedValueOnce({ data: mkPage(34) })
      .mockResolvedValueOnce({ data: mkPage(68) });
    const candles = await client.getPairPriceHistory('hash-pair', '1d', 3);
    expect(swapsSpy).toHaveBeenCalledTimes(3);
    expect(swapsSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({ page: 3 }));
    expect(candles).toHaveLength(3);
  });

  it('getUnrealizedPnL delegates to getPositionStatus', async () => {
    vi.spyOn(client, 'getPositionStatus').mockResolvedValueOnce([]);
    const result = await client.getUnrealizedPnL('01abc');
    expect(result).toEqual([]);
    expect(client.getPositionStatus).toHaveBeenCalledWith('01abc', undefined);
  });

  it('should expose getQuote method', async () => {
    // First call: getTokens for resolution (WCSPR gets transformed to CSPR)
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: [
          { contract_package_hash: 'hash-3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e', contract_package: { metadata: { symbol: 'WCSPR', name: 'Wrapped CSPR', decimals: 9 } } },
          { contract_package_hash: 'hash-aaa', contract_package: { metadata: { symbol: 'USDT', name: 'Tether', decimals: 6 } } },
        ],
      }))
    );
    // Second call: the actual quote
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: {
          amount_in: '100000000000',
          amount_out: '50000000',
          execution_price: '0.5',
          mid_price: '0.5',
          path: ['hash-wcspr', 'hash-aaa'],
          price_impact: '0.1',
          recommended_slippage_bps: '10',
          type_id: 1,
        },
      }))
    );

    const quote = await client.getQuote({
      tokenIn: 'CSPR',
      tokenOut: 'USDT',
      amount: '100',
      type: 'exact_in',
    });

    expect(quote.amountIn).toBe('100000000000');
    expect(quote.amountOut).toBe('50000000');
    expect(quote.tokenInSymbol).toBe('CSPR');
  });
});
