const { createClient } = require('@supabase/supabase-js');

const MAX_FINITE_SLOTS = 5;

// Vercel Serverless Function: GET / POST /api/admin-requests
// お嬢専用のBOOTH枠解放申請一覧＆1クリック承認／却下API（X-Admin-Secret で保護）
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Secret');

  if (req.method === 'OPTIONS') return res.status(204).end();

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const adminSecret = process.env.ADMIN_LICENSE_SECRET;

  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY が未設定です。' });
  }
  if (!adminSecret) {
    return res.status(503).json({ error: 'ADMIN_LICENSE_SECRET が未設定です。' });
  }

  const provided = String(req.headers['x-admin-secret'] || '').trim();
  if (!provided || provided !== adminSecret) {
    return res.status(401).json({ error: '管理者シークレットキーが正しくありません。' });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  try {
    if (req.method === 'GET') {
      const { data, error } = await supabase
        .from('license_requests')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(200);

      if (error) throw error;
      return res.status(200).json({ success: true, requests: data || [] });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const requestId = String(body.request_id || '').trim();
      const action = String(body.action || '').trim();
      const adminNote = String(body.admin_note || '').trim().slice(0, 120);

      if (!requestId || (action !== 'approve' && action !== 'reject')) {
        return res.status(400).json({ error: 'request_id と action (approve / reject) が必要です。' });
      }

      const { data: reqRow, error: selErr } = await supabase
        .from('license_requests')
        .select('*')
        .eq('id', requestId)
        .single();

      if (selErr || !reqRow) {
        return res.status(404).json({ error: '対象の申請が見つかりません。' });
      }
      if (reqRow.status !== 'pending') {
        return res.status(400).json({ error: 'この申請はすでに処理済みです。' });
      }

      if (action === 'reject') {
        const { error: rejErr } = await supabase
          .from('license_requests')
          .update({
            status: 'rejected',
            admin_note: adminNote || '注文番号を確認できませんでした',
            processed_at: new Date().toISOString()
          })
          .eq('id', requestId)
          .eq('status', 'pending');

        if (rejErr) throw rejErr;
        return res.status(200).json({ success: true, message: '申請を却下しました。' });
      }

      // action === 'approve': 組織の max_books を自動拡張
      const { data: org, error: orgErr } = await supabase
        .from('organizations')
        .select('id, max_books')
        .eq('id', reqRow.org_id)
        .single();

      if (orgErr || !org) {
        return res.status(404).json({ error: '申請元の店舗が見つかりません。' });
      }

      const currentMax = typeof org.max_books === 'number' ? org.max_books : 1;
      let nextMax = currentMax;
      const ltype = reqRow.license_type;

      if (ltype === 'unlimited') {
        nextMax = -1;
      } else if (ltype === 'add_1') {
        nextMax = currentMax === -1 ? -1 : Math.min(MAX_FINITE_SLOTS, currentMax + 1);
      } else if (/^set_[2-5]$/.test(ltype)) {
        const target = parseInt(ltype.split('_')[1], 10);
        nextMax = currentMax === -1 ? -1 : Math.max(currentMax, target);
      }

      // 排他的に承認へ更新
      const { data: claimed, error: claimErr } = await supabase
        .from('license_requests')
        .update({
          status: 'approved',
          admin_note: adminNote,
          processed_at: new Date().toISOString()
        })
        .eq('id', requestId)
        .eq('status', 'pending')
        .select()
        .maybeSingle();

      if (claimErr) throw claimErr;
      if (!claimed) {
        return res.status(409).json({ error: 'すでに処理済みです。' });
      }

      const { error: updErr } = await supabase
        .from('organizations')
        .update({ max_books: nextMax })
        .eq('id', reqRow.org_id);

      if (updErr) {
        await supabase
          .from('license_requests')
          .update({ status: 'pending', processed_at: null })
          .eq('id', requestId);
        throw updErr;
      }

      const msg = nextMax === -1
        ? `承認完了！「${reqRow.org_name}」を無制限パスへ解放しました。`
        : `承認完了！「${reqRow.org_name}」のイベント上限を ${nextMax} 枠へ解放しました。`;

      return res.status(200).json({ success: true, max_books: nextMax, message: msg });
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[admin-requests error]:', err);
    return res.status(500).json({ error: '処理に失敗しました: ' + err.message });
  }
};
