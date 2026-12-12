declare const __API_BASE__: string;
declare const __STALE_AFTER_DAYS__: number;

declare module "*.png" {
  const dataUrl: string;
  export default dataUrl;
}

interface GrepolisGameGlobal {
  townId?: number;
  player_id?: number;
  player_name?: string;
  alliance_id?: number;
  premium_user?: boolean;
  premium_features?: Record<string, number | string | Record<string, unknown>>;
  premium_data?: Record<string, number | string | Record<string, unknown>>;
}

interface GrepolisGameDataPremiumGlobal {
  isAdvisorActivated?: (slug: string) => boolean;
  hasCurator?: () => boolean;
  [predicate: string]: ((...args: unknown[]) => unknown) | undefined;
}

interface GrepolisTimestampGlobal {
  now?: () => number | string;
}

interface GrepolisWindowInstance {
  setWidth: (w: number) => void;
  setHeight: (h: number) => void;
  setContent: (html: string) => void;
}

interface GrepolisWindowManagerGlobal {
  TYPE_DIALOG: unknown;
  Create: (type: unknown, title: string) => GrepolisWindowInstance | null | undefined;
}

interface GtmePerfStats {
  observerCallbacks: number;
  observerFlushes: number;
  scrapeCount: number;
  lastScrapeMs: number;
  scrapeSamplesMs: number[];
  bootMs?: number;
}

interface Window {
  Game?: GrepolisGameGlobal;
  GameDataPremium?: GrepolisGameDataPremiumGlobal;
  Timestamp?: GrepolisTimestampGlobal;
  GPWindowMgr?: GrepolisWindowManagerGlobal;
  __GTME_PERF__?: boolean | GtmePerfStats;
}

declare namespace Express {
  interface Request {
    user?: {
      _id: string;
      username: string;
      approvedAt: Date | null;
      createdAt: Date;
      consentedAt: Date | null;
      consentedPolicyVersion: string | null;
    };
    consentedAt?: Date | null;
    consentedPolicyVersion?: string | null;
  }
}
