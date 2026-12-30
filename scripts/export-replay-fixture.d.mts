export const FIXTURE_SCHEMA_VERSION: number;
export const REQUIRED_MARKET_TOTAL_SYMBOLS: readonly string[];
export const REPRESENTATIVE_PUBLIC_SYMBOLS: readonly string[];
export const ALLOWED_PUBLIC_SYMBOLS: readonly string[];
export const PUBLIC_SYMBOL_NAMES: Readonly<Record<string, string>>;

export interface ParsedExportCli {
  help: boolean;
  dbPath?: string;
  tradeDate?: string | null;
  outPath?: string | null;
  allowMissingRepresentatives?: boolean;
}

export interface ExportReplayFixtureOptions {
  dbPath: string;
  tradeDate?: string | null;
  allowMissingRepresentatives?: boolean;
}

export type ExportedBarTuple =
  | [number, string, number, number, number, number]
  | [number, string, number, number, number, number, string];

export interface ExportedReplayFixture {
  schemaVersion: number;
  tradeDate: string;
  prevTradeDate: string;
  symbols: string[];
  representativeSymbols: Array<{ symbol: string; name: string }>;
  tradingDays: Array<{ date: string; isOpen: boolean }>;
  auctionSnapshots: Array<{
    symbol: string;
    tradeDate: string;
    openPrice: number;
    auctionTurnover: number;
    capturedAt: number;
  }>;
  intradayBars: Record<
    string,
    Record<
      string,
      {
        source: string;
        rows: ExportedBarTuple[];
      }
    >
  >;
}

export function resolveDefaultDbPath(
  env?: Record<string, string | undefined>,
  homedir?: string
): string;

export function parseExportCli(argv: readonly string[]): ParsedExportCli;

export function exportReplayFixtureFromDb(
  options: ExportReplayFixtureOptions
): ExportedReplayFixture;
