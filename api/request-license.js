const { createClient } = require('@supabase/supabase-js');

const VALID_TYPES = ['add_1', 'set_2', 'set_3', 'set_4', 'set_5', 'unlimited'];

// Vercel Serverless Function: GET / POST /api/request-license
// 購入者がBOOTH注文番号を入力してイベント枠の解放を申請するAPI
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(204).end();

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

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  try {
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData || !userData.user) {
      return res.status(401).json({ error: 'セッションが無効です。再ログインしてください。' });
    }

    const { data: profile, error: profErr } = await supabase
      .from('member_profiles')
      .select('org_id, role, display_name')
      .eq('id', userData.user.id)
      .single();

    if (profErr || !profile) {
      return res.status(403).json({ error: 'ユーザープロフィールが見つかりません。' });
    }
    if (profile.role !== 'master') {
      return res.status(403).json({ error: '枠の拡張申請ができるのはマスター（オーナー）のみです。' });
    }

    if (req.method === 'GET') {
      const { data: reqs, error } = await supabase
        .from('license_requests')
        .select('id, booth_order_id, license_type, status, admin_note, created_at, processed_at')
        .eq('org_id', profile.org_id)
        .order('created_at', { ascending: false })
        .limit(20);

      if (error) throw error;
      return res.status(200).json({ success: true, requests: reqs || [] });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const orderId = String(body.booth_order_id || '').trim().replace(/^#/, '');
      const licenseType = String(body.license_type || '').trim();

      if (!orderId || orderId.length < 4 || orderId.length > 40) {
        return res.status(400).json({ error: 'BOOTHの注文番号を正しく入力してください（例: 12345678）。' });
      }
      if (!VALID_TYPES.includes(licenseType)) {
        return res.status(400).json({ error: '購入プランを選択してください。' });
      }

      const { data: org, error: orgErr } = await supabase
        .from('organizations')
        .select('id, name, max_books')
        .eq('id', profile.org_id)
        .single();

      if (orgErr || !org) {
        return res.status(404).json({ error: '店舗情報が見つかりません。' });
      }

      const currentMax = typeof org.max_books === 'number' ? org.max_books : 1;
      if (currentMax === -1) {
        return res.status(400).json({ error: 'すでに「無制限パス」が適用済みのため、追加申請は不要です。' });
      }
      if (/^set_[2-5]$/.test(licenseType)) {
        const target = parseInt(licenseType.split('_')[1], 10);
        if (currentMax >= target) {
          return res.status(400).json({ error: `現在の上限（${currentMax}枠）がすでに${target}枠以上です。` });
        }
      }

      // 二重申請チェック
      const { data: dup } = await supabase
        .from('license_requests')
        .select('id, status')
        .eq('booth_order_id', orderId)
        .neq('status', 'rejected')
        .maybeSingle();

      if (dup) {
        return res.status(409).json({
          error: dup.status === 'approved'
            ? 'このBOOTH注文番号はすでに承認・枠解放済みです。'
            : 'このBOOTH注文番号はすでに申請済みです。オーナーの承認をお待ちください。'
        });
      }

      const { data: created, error: insErr } = await supabase
        .from('license_requests')
        .insert({
          org_id: org.id,
          org_name: org.name || '',
          requester_user_id: userData.user.id,
          requester_name: profile.display_name || '',
          booth_order_id: orderId,
          license_type: licenseType,
          status: 'pending'
        })
        .select('id, booth_order_id, license_type, status, created_at')
        .single();

      if (insErr) throw insErr;

      return res.status(200).json({
        success: true,
        request: created,
        message: '申請を受け付けました！確認後、自動的にイベント枠が解放されます。'
      });
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[request-license error]:', err);
    return res.status(500).json({ error: '処理に失敗しました: ' + err.message });
  }
};
