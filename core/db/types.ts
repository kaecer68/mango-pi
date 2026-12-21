/** M2 起在每個租戶獨立 catalog.db 實作的介面型別（M1 僅匯出 TypeScript 型別）。 */
export type LicenseType = "ai_commercial" | "client_owned" | "ofl_font" | "licensed_stock";

export interface AssetRecord {
  id?: number;
  tenant_id: string;
  brand_id: string;
  campaign_id?: string;
  path: string;
  sha256: string;
  mime_type: string;
  width?: number;
  height?: number;
  duration_sec?: number;
  license_type: LicenseType;
  commercial_cleared: boolean;
  created_at: string;
  metadata?: Record<string, unknown>;
}

export interface UsageLedgerEntry {
  id?: number;
  timestamp: string;
  campaign_id?: string;
  task_id?: string;
  role_id: string;
  provider: string;
  model: string;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
}

export interface LoopLock {
  tenant_id: string;
  brand_id: string;
  loop_id: string;
  acquired_at: string;
  expires_at: string;
  owner: string;
}
