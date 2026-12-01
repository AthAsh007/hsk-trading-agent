// Market ids are matched loosely, so "eth", "WETH", "tWETH" and "TWETH" all find the tWETH market,
// and "HSK" finds the mainnet HSK market. Models and people rarely type the exact case.

/** Upper-case, then drop a leading testnet "T" and wrapped "W" prefix: tWETH -> ETH, WHSK -> HSK. */
const core = (s: string) => s.trim().toUpperCase().replace(/^T(?=W?[A-Z]{3})/, "").replace(/^W(?=[A-Z]{3})/, "");

/** The exact market id for what was typed, or undefined. An exact (case-insensitive) match wins over a core match. */
export function findMarketId(input: string | null | undefined, ids: string[]): string | undefined {
  if (!input) return undefined;
  const up = input.trim().toUpperCase();
  return ids.find((id) => id.toUpperCase() === up) ?? ids.find((id) => core(id) === core(input));
}
