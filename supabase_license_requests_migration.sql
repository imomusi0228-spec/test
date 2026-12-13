-- ============================================================================
-- VRC Cast Companion: BOOTH注文番号によるイベント枠解放申請テーブル
-- Supabase Dashboard -> SQL Editor に貼り付けて「Run」を1回実行してください
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.license_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  org_name text NOT NULL DEFAULT '',
  requester_user_id uuid NOT NULL,
  requester_name text NOT NULL DEFAULT '',
  booth_order_id text NOT NULL,
  license_type text NOT NULL CHECK (license_type IN ('add_1', 'set_2', 'set_3', 'set_4', 'set_5', 'unlimited')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  admin_note text DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

-- 却下されたもの以外の注文番号は一意（二重申請をDBレベルで完全防止）
CREATE UNIQUE INDEX IF NOT EXISTS idx_license_requests_unique_order
  ON public.license_requests (booth_order_id)
  WHERE status <> 'rejected';

CREATE INDEX IF NOT EXISTS idx_license_requests_status_created
  ON public.license_requests (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_license_requests_org_id
  ON public.license_requests (org_id, created_at DESC);

-- RLS有効化（クライアント直接操作禁止・サーバーAPI経由のみ）
ALTER TABLE public.license_requests ENABLE ROW LEVEL SECURITY;
