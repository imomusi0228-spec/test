const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const PREFIX_MAP = {
  add_1: '1ADD',
  set_2: '2MAX',
  set_3: '3MAX',
  set_4: '4MAX',
  set_5: '5MAX',
  unlimited: 'UNLM'
};

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomSegment(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CHARS[bytes[i] % CHARS.length];
  }
  return out;
}

function generateLicenseCode(type) {
  const tag = PREFIX_MAP[type] || 'SLOT';
  return `VCC-${tag}-${randomSegment(4)}-${randomSegment(4)}`;
}

// Vercel Serverless Function: GET/POST /api/admin-licenses
// お嬢専用のシリアルコード一括発行＆一覧確認API（X-Admin-Secret で保護）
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
    return res.status(503).json({
      error: 'Vercelの環境変数「ADMIN_LICENSE_SECRET」が未設定です。Vercel管理画面で任意の管理者パスワードを設定してから再デプロイしてください。'
    });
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
        .from('license_keys')
        .select('code, license_type, is_used, used_by_org_id, used_at, memo, created_at')
        .order('created_at', { ascending: false })
        .limit(300);

      if (error) throw error;
      return res.status(200).json({ success: true, keys: data || [] });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const licenseType = String(body.license_type || '').trim();
      const count = Math.min(100, Math.max(1, parseInt(body.count, 10) || 1));
      const memo = String(body.memo || '').trim().slice(0, 120);

      if (!PREFIX_MAP[licenseType]) {
        return res.status(400).json({ error: '不正なライセンス種別です。' });
      }

      const rows = [];
      const seen = new Set();
      while (rows.length < count) {
        const code = generateLicenseCode(licenseType);
        if (!seen.has(code)) {
          seen.add(code);
          rows.push({
            code,
            license_type: licenseType,
            is_used: false,
            memo
          });
        }
      }

      const { data, error } = await supabase
        .from('license_keys')
        .insert(rows)
        .select('code, license_type, is_used, memo, created_at');

      if (error) throw error;
      return res.status(200).json({
        success: true,
        generated: data || []
      });
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[admin-licenses error]:', err);
    return res.status(500).json({ error: '処理に失敗しました: ' + err.message });
  }
};
