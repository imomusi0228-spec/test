-- ============================================================================
-- VRC Cast Companion: セキュリティ強化（RLS全面適用）＆ 手帳別担当キャスト制御
-- Supabase Dashboard -> SQL Editor に貼り付けて「Run」を1回実行してください
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. books テーブルに VRChat 読み取り専用トークン (udon_token) を追加
ALTER TABLE public.books
ADD COLUMN IF NOT EXISTS udon_token text;

UPDATE public.books
SET udon_token = encode(gen_random_bytes(16), 'hex')
WHERE udon_token IS NULL OR udon_token = '';

ALTER TABLE public.books
ALTER COLUMN udon_token SET DEFAULT encode(gen_random_bytes(16), 'hex');

ALTER TABLE public.books
ALTER COLUMN udon_token SET NOT NULL;

-- 2. 手帳ごとの担当キャスト割当テーブル（案2：指定されたキャストのみ閲覧・編集可）
CREATE TABLE IF NOT EXISTS public.book_members (
  book_id uuid NOT NULL REFERENCES public.books(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES public.member_profiles(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, member_id)
);

CREATE INDEX IF NOT EXISTS idx_book_members_member_id ON public.book_members (member_id);

-- 3. RLS用ヘルパー関数（SECURITY DEFINER で再帰を回避しつつ厳密判定）
CREATE OR REPLACE FUNCTION public.current_user_org_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT org_id FROM public.member_profiles WHERE id = auth.uid() LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_user_is_master()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.member_profiles
    WHERE id = auth.uid() AND role = 'master'
  );
$$;

CREATE OR REPLACE FUNCTION public.can_access_book(target_book_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.books b
    JOIN public.member_profiles mp ON mp.id = auth.uid()
    WHERE b.id = target_book_id
      AND b.org_id = mp.org_id
      AND (
        mp.role = 'master'
        OR EXISTS (
          SELECT 1 FROM public.book_members bm
          WHERE bm.book_id = b.id AND bm.member_id = mp.id
        )
      )
  );
$$;

-- 4. 既存ポリシーをすべてクリアして作り直す（抜け道ゼロ）
DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('organizations', 'member_profiles', 'books', 'book_members', 'guests', 'realtime_events')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END $$;

-- 5. 全テーブルで RLS を有効化（未ログイン anon は全件拒否）
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.books ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.book_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.realtime_events ENABLE ROW LEVEL SECURITY;

-- organizations: 自店舗のみ閲覧可（更新はサーバーAPI経由のみ）
CREATE POLICY "org_select_own" ON public.organizations
  FOR SELECT TO authenticated
  USING (id = public.current_user_org_id());

-- member_profiles: 自分は常に閲覧可、マスターは自店舗メンバーを閲覧・更新・除外可
CREATE POLICY "mp_select_own_or_org_master" ON public.member_profiles
  FOR SELECT TO authenticated
  USING (
    id = auth.uid()
    OR (org_id = public.current_user_org_id() AND public.current_user_is_master())
  );

CREATE POLICY "mp_update_master" ON public.member_profiles
  FOR UPDATE TO authenticated
  USING (org_id = public.current_user_org_id() AND public.current_user_is_master())
  WITH CHECK (org_id = public.current_user_org_id() AND public.current_user_is_master());

CREATE POLICY "mp_delete_master" ON public.member_profiles
  FOR DELETE TO authenticated
  USING (org_id = public.current_user_org_id() AND public.current_user_is_master() AND id <> auth.uid());

-- books: マスターは自店舗全手帳、キャストは book_members に割り当てられた手帳のみ閲覧可
CREATE POLICY "books_select_authorized" ON public.books
  FOR SELECT TO authenticated
  USING (public.can_access_book(id));

CREATE POLICY "books_delete_master" ON public.books
  FOR DELETE TO authenticated
  USING (org_id = public.current_user_org_id() AND public.current_user_is_master());

-- book_members: マスターは自店舗手帳の担当割当を管理可、キャストは自分の割当のみ閲覧可
CREATE POLICY "bm_select_own_or_master" ON public.book_members
  FOR SELECT TO authenticated
  USING (
    member_id = auth.uid()
    OR (
      public.current_user_is_master()
      AND EXISTS (SELECT 1 FROM public.books b WHERE b.id = book_id AND b.org_id = public.current_user_org_id())
    )
  );

CREATE POLICY "bm_insert_master" ON public.book_members
  FOR INSERT TO authenticated
  WITH CHECK (
    public.current_user_is_master()
    AND EXISTS (SELECT 1 FROM public.books b WHERE b.id = book_id AND b.org_id = public.current_user_org_id())
  );

CREATE POLICY "bm_delete_master" ON public.book_members
  FOR DELETE TO authenticated
  USING (
    public.current_user_is_master()
    AND EXISTS (SELECT 1 FROM public.books b WHERE b.id = book_id AND b.org_id = public.current_user_org_id())
  );

-- guests: can_access_book(book_id) を満たすログイン済みメンバーのみ読み書き可
CREATE POLICY "guests_select_authorized" ON public.guests
  FOR SELECT TO authenticated
  USING (public.can_access_book(book_id));

CREATE POLICY "guests_insert_authorized" ON public.guests
  FOR INSERT TO authenticated
  WITH CHECK (public.can_access_book(book_id));

CREATE POLICY "guests_update_authorized" ON public.guests
  FOR UPDATE TO authenticated
  USING (public.can_access_book(book_id))
  WITH CHECK (public.can_access_book(book_id));

CREATE POLICY "guests_delete_authorized" ON public.guests
  FOR DELETE TO authenticated
  USING (public.can_access_book(book_id));

-- realtime_events: 自店舗メンバーのみ閲覧可
CREATE POLICY "events_select_own_org" ON public.realtime_events
  FOR SELECT TO authenticated
  USING (org_id = public.current_user_org_id());
