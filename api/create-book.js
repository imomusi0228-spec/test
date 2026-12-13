const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

// Vercel Serverless Function: POST /api/create-book
// サーバー側で組織の手帳作成上限（max_books）を厳密チェックして手帳を作成します
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ error: 'Server environment variables are not configured.' });
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({ error: '認証トークンが見つかりません。再ログインしてください。' });
  }

  const name = (req.body && req.body.name ? String(req.body.name) : '').trim();
  if (!name) {
    return res.status(400).json({ error: '手帳の名前を入力してください。' });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  try {
    // 1. トークンからログインユーザーを検証
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData || !userData.user) {
      return res.status(401).json({ error: 'セッションが無効です。再ログインしてください。' });
    }

    // 2. プロフィールと権限（master限定）を確認
    const { data: profile, error: profErr } = await supabase
      .from('member_profiles')
      .select('org_id, role')
      .eq('id', userData.user.id)
      .single();

    if (profErr || !profile) {
      return res.status(403).json({ error: 'ユーザープロフィールが見つかりません。' });
    }
    if (profile.role !== 'master') {
      return res.status(403).json({ error: '新しい手帳を作成できるのはマスター（オーナー）のみです。' });
    }

    // 3. 組織の max_books を取得（マイグレーション未適用でも1枠として安全動作）
    let maxBooks = 1;
    const { data: org, error: orgErr } = await supabase
      .from('organizations')
      .select('*')
      .eq('id', profile.org_id)
      .single();

    if (orgErr || !org) {
      return res.status(404).json({ error: '店舗情報が見つかりません。' });
    }
    if (typeof org.max_books === 'number') {
      maxBooks = org.max_books;
    }

    // 4. 現在の手帳数をカウント
    const { count: currentCount, error: countErr } = await supabase
      .from('books')
      .select('id', { count: 'exact', head: true })
      .eq('org_id', profile.org_id);

    if (countErr) throw countErr;

    const usedCount = currentCount || 0;
    if (maxBooks !== -1 && usedCount >= maxBooks) {
      return res.status(403).json({
        error: `イベント（手帳）の作成上限（${maxBooks}枠）に達しています。枠を追加するにはライセンスコードを入力してください。`,
        code: 'BOOK_LIMIT_REACHED',
        current_count: usedCount,
        max_books: maxBooks
      });
    }

    // 5. 手帳を作成（VRChat読み取り用トークンを自動発行）
    const udonToken = crypto.randomBytes(16).toString('hex');
    const { data: created, error: insertErr } = await supabase
      .from('books')
      .insert({ org_id: profile.org_id, name, udon_token: udonToken })
      .select()
      .single();

    if (insertErr) throw insertErr;

    return res.status(200).json({
      success: true,
      book: created,
      current_count: usedCount + 1,
      max_books: maxBooks
    });
  } catch (err) {
    console.error('[create-book error]:', err);
    return res.status(500).json({ error: '手帳の作成に失敗しました: ' + err.message });
  }
};
