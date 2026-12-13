const { createClient } = require('@supabase/supabase-js');

const MAX_FINITE_SLOTS = 5;

const TYPE_LABELS = {
  add_1: '＋1枠追加',
  set_2: '2枠拡張',
  set_3: '3枠拡張',
  set_4: '4枠拡張',
  set_5: '5枠拡張',
  unlimited: '無制限パス'
};

// Vercel Serverless Function: POST /api/redeem-license
// シリアルコードを検証・消費して組織の max_books を拡張します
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

  const rawCode = (req.body && req.body.code ? String(req.body.code) : '').trim().toUpperCase();
  if (!rawCode) {
    return res.status(400).json({ error: 'ライセンスコードを入力してください。' });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  try {
    // 1. ユーザー＆マスター権限の検証
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData || !userData.user) {
      return res.status(401).json({ error: 'セッションが無効です。再ログインしてください。' });
    }

    const { data: profile, error: profErr } = await supabase
      .from('member_profiles')
      .select('org_id, role')
      .eq('id', userData.user.id)
      .single();

    if (profErr || !profile) {
      return res.status(403).json({ error: 'ユーザープロフィールが見つかりません。' });
    }
    if (profile.role !== 'master') {
      return res.status(403).json({ error: 'ライセンスコードを適用できるのはマスター（オーナー）のみです。' });
    }

    // 2. 現在の組織の max_books を確認
    const { data: org, error: orgErr } = await supabase
      .from('organizations')
      .select('*')
      .eq('id', profile.org_id)
      .single();

    if (orgErr || !org) {
      return res.status(404).json({ error: '店舗情報が見つかりません。' });
    }
    if (typeof org.max_books !== 'number') {
      return res.status(500).json({
        error: 'データベースのライセンス設定（max_books）が未適用です。管理者へお問い合わせください。'
      });
    }

    const currentMax = org.max_books;

    // 3. コードの検索
    const { data: keyRow, error: keyErr } = await supabase
      .from('license_keys')
      .select('*')
      .eq('code', rawCode)
      .maybeSingle();

    if (keyErr) {
      if (keyErr.message && keyErr.message.includes('license_keys')) {
        return res.status(500).json({
          error: 'ライセンス管理テーブルが未作成です。SupabaseでマイグレーションSQLを実行してください。'
        });
      }
      throw keyErr;
    }

    if (!keyRow) {
      return res.status(404).json({ error: '無効なライセンスコードです。入力内容をご確認ください。' });
    }
    if (keyRow.is_used) {
      return res.status(400).json({ error: 'このライセンスコードはすでに使用済みです。' });
    }

    // 4. 新しい上限値を計算（無駄遣いになる場合はコードを消費せずに拒否）
    let nextMax = currentMax;
    const ltype = keyRow.license_type;

    if (ltype === 'unlimited') {
      if (currentMax === -1) {
        return res.status(400).json({ error: 'すでに「無制限パス」が適用済みのため、このコードは消費せず保護されました。' });
      }
      nextMax = -1;
    } else if (ltype === 'add_1') {
      if (currentMax === -1) {
        return res.status(400).json({ error: 'すでに「無制限パス」が適用済みのため、追加枠コードは不要です（未消費）。' });
      }
      if (currentMax >= MAX_FINITE_SLOTS) {
        return res.status(400).json({
          error: `通常追加枠の上限（最大${MAX_FINITE_SLOTS}枠）に達しています。これ以上増やす場合は「無制限パス」をご利用ください（コード未消費）。`
        });
      }
      nextMax = Math.min(MAX_FINITE_SLOTS, currentMax + 1);
    } else if (/^set_[2-5]$/.test(ltype)) {
      const target = parseInt(ltype.split('_')[1], 10);
      if (currentMax === -1) {
        return res.status(400).json({ error: 'すでに「無制限パス」が適用済みのため、このコードは不要です（未消費）。' });
      }
      if (currentMax >= target) {
        return res.status(400).json({
          error: `現在の上限（${currentMax}枠）がすでに${target}枠以上のため、このコードは消費せず保護されました。`
        });
      }
      nextMax = target;
    } else {
      return res.status(400).json({ error: '未対応のライセンス種別です。' });
    }

    // 5. 排他的にコードを使用済みへ更新（二重使用防止）
    const { data: claimed, error: claimErr } = await supabase
      .from('license_keys')
      .update({
        is_used: true,
        used_by_org_id: profile.org_id,
        used_at: new Date().toISOString()
      })
      .eq('code', rawCode)
      .eq('is_used', false)
      .select()
      .maybeSingle();

    if (claimErr) throw claimErr;
    if (!claimed) {
      return res.status(409).json({ error: 'このライセンスコードはすでに使用済みです。' });
    }

    // 6. 組織の上限を更新
    const { error: updErr } = await supabase
      .from('organizations')
      .update({ max_books: nextMax })
      .eq('id', profile.org_id);

    if (updErr) {
      // 万一更新に失敗したらコードを未使用へロールバック
      await supabase
        .from('license_keys')
        .update({ is_used: false, used_by_org_id: null, used_at: null })
        .eq('code', rawCode);
      throw updErr;
    }

    const label = TYPE_LABELS[ltype] || ltype;
    const msg = nextMax === -1
      ? `「${label}」を適用しました！イベント（手帳）を無制限に作成できます。`
      : `「${label}」を適用しました！イベント（手帳）の上限が ${nextMax} 枠になりました。`;

    return res.status(200).json({
      success: true,
      license_type: ltype,
      max_books: nextMax,
      message: msg
    });
  } catch (err) {
    console.error('[redeem-license error]:', err);
    return res.status(500).json({ error: 'ライセンスの適用に失敗しました: ' + err.message });
  }
};
