-- ============================================================================
-- VRC Cast Companion: イベント枠（手帳上限）＆ライセンスコード機構マイグレーション
-- Supabase Dashboard -> SQL Editor に貼り付けて「Run」を1回実行してください
-- ============================================================================

-- 1. 組織テーブルへ手帳作成上限カラムを追加（初期値: 1枠無料 / -1: 無制限）
ALTER TABLE public.organizations
ADD COLUMN IF NOT EXISTS max_books integer NOT NULL DEFAULT 1;

-- 2. シリアルコード管理テーブルを作成
CREATE TABLE IF NOT EXISTS public.license_keys (
  code text PRIMARY KEY,
  license_type text NOT NULL CHECK (license_type IN ('add_1', 'set_2', 'set_3', 'set_4', 'set_5', 'unlimited')),
  is_used boolean NOT NULL DEFAULT false,
  used_by_org_id uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  used_at timestamptz,
  memo text DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_license_keys_created_at ON public.license_keys (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_license_keys_is_used ON public.license_keys (is_used);

-- 3. RLS（Row Level Security）を有効化（クライアントからの直接参照・改ざんを完全禁止）
--    ※ サーバー側API（SUPABASE_SERVICE_ROLE_KEY）のみ読み書き可能
ALTER TABLE public.license_keys ENABLE ROW LEVEL SECURITY;
