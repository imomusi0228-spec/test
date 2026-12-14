const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');

const MAX_FINITE_SLOTS = 5;
const VALID_TYPES = ['add_1', 'set_2', 'set_3', 'set_4', 'set_5', 'unlimited'];

const TYPE_LABELS = {
  add_1: '＋1枠追加',
  set_2: '2枠拡張',
  set_3: '3枠拡張',
  set_4: '4枠拡張',
  set_5: '5枠拡張',
  unlimited: '無制限パス'
};

async function sendAdminEmailNotification({ orderId, licenseType, orgName, requesterName }) {
  const gmailUser = (process.env.GMAIL_USER || '').trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  const notifyTo = (process.env.ADMIN_NOTIFY_TO || gmailUser).trim();

  if (!gmailUser || !gmailPass || !notifyTo) {
    return;
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: gmailUser,
      pass: gmailPass
    }
  });

  const planLabel = TYPE_LABELS[licenseType] || licenseType;
  const nowStr = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });

  await transporter.sendMail({
    from: `"VRC Cast Companion" <${gmailUser}>`,
    to: notifyTo,
    subject: `【VRC Cast Companion】BOOTH枠解放の承認待ち申請 (#${orderId} / ${planLabel})`,
    text: [
      'BOOTHのイベント枠拡張について、新しい承認待ち申請が届きました。',
      '',
      `■ BOOTH注文番号 : #${orderId}`,
      `■ 希望プラン     : ${planLabel}`,
      `■ 店舗名         : ${orgName || '(未設定)'}`,
      `■ 申請者         : ${requesterName || '(未設定)'}`,
      `■ 申請日時       : ${nowStr}`,
      '',
      '▼ 1クリック承認画面はこちら',
      'https://vrc-cast-companion.vercel.app/admin-licenses.html',
      '',
      'BOOTHの注文一覧で注文番号を確認のうえ、「承認して解放」を押してください。'
    ].join('\n')
  });
}

// Vercel Serverless Function: GET / POST /api/redeem-license
// - GET  : 自店舗のBOOTH枠解放申請一覧を取得
// - POST (booth_order_id あり) : BOOTH注文番号による枠解放申請を登録
// - POST (code あり)           : シリアルコードを検証・消費して枠を即時拡張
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
      return res.status(403).json({ error: '枠の拡張・申請ができるのはマスター（オーナー）のみです。' });
    }

    // --- GET: 自店舗のBOOTH申請履歴を取得 ---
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

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const body = req.body || {};

    // 現在の組織情報
    const { data: org, error: orgErr } = await supabase
      .from('organizations')
      .select('id, name, max_books')
      .eq('id', profile.org_id)
      .single();

    if (orgErr || !org) {
      return res.status(404).json({ error: '店舗情報が見つかりません。' });
    }
    const currentMax = typeof org.max_books === 'number' ? org.max_books : 1;

    // --- POST (1): BOOTH注文番号による枠解放申請 ---
    if (body.booth_order_id !== undefined) {
      const orderId = String(body.booth_order_id || '').trim().replace(/^#/, '');
      const licenseType = String(body.license_type || '').trim();

      if (!orderId || orderId.length < 4 || orderId.length > 40) {
        return res.status(400).json({ error: 'BOOTHの注文番号を正しく入力してください（例: 12345678）。' });
      }
      if (!VALID_TYPES.includes(licenseType)) {
        return res.status(400).json({ error: '購入プランを選択してください。' });
      }
      if (currentMax === -1) {
        return res.status(400).json({ error: 'すでに「無制限パス」が適用済みのため、追加申請は不要です。' });
      }
      if (/^set_[2-5]$/.test(licenseType)) {
        const target = parseInt(licenseType.split('_')[1], 10);
        if (currentMax >= target) {
          return res.status(400).json({ error: `現在の上限（${currentMax}枠）がすでに${target}枠以上です。` });
        }
      }

      // 事前登録済み（お嬢手動登録 or GAS自動登録）の注文番号があれば待ち時間0秒で即時解放！
      const preKeyCode = `BOOTH-${orderId}`;
      const { data: preKey } = await supabase
        .from('license_keys')
        .select('*')
        .eq('code', preKeyCode)
        .maybeSingle();

      if (preKey) {
        if (preKey.is_used) {
          return res.status(409).json({ error: 'このBOOTH注文番号はすでに使用・枠解放済みです。' });
        }

        const preType = preKey.license_type;
        let nextMax = currentMax;
        if (preType === 'unlimited') {
          nextMax = -1;
        } else if (preType === 'add_1') {
          if (currentMax >= MAX_FINITE_SLOTS) {
            return res.status(400).json({ error: `通常追加枠の上限（最大${MAX_FINITE_SLOTS}枠）に達しています。` });
          }
          nextMax = Math.min(MAX_FINITE_SLOTS, currentMax + 1);
        } else if (/^set_[2-5]$/.test(preType)) {
          const target = parseInt(preType.split('_')[1], 10);
          if (currentMax >= target) {
            return res.status(400).json({ error: `現在の上限（${currentMax}枠）がすでに${target}枠以上です。` });
          }
          nextMax = target;
        }

        const { data: claimed, error: claimErr } = await supabase
          .from('license_keys')
          .update({
            is_used: true,
            used_by_org_id: org.id,
            used_at: new Date().toISOString()
          })
          .eq('code', preKeyCode)
          .eq('is_used', false)
          .select()
          .maybeSingle();

        if (claimErr) throw claimErr;
        if (!claimed) {
          return res.status(409).json({ error: 'このBOOTH注文番号はすでに使用済みです。' });
        }

        const { error: updErr } = await supabase
          .from('organizations')
          .update({ max_books: nextMax })
          .eq('id', org.id);

        if (updErr) {
          await supabase
            .from('license_keys')
            .update({ is_used: false, used_by_org_id: null, used_at: null })
            .eq('code', preKeyCode);
          throw updErr;
        }

        // 履歴として approved レコードも記録（重複時は無視）
        await supabase.from('license_requests').insert({
          org_id: org.id,
          org_name: org.name || '',
          requester_user_id: userData.user.id,
          requester_name: profile.display_name || '',
          booth_order_id: orderId,
          license_type: preType,
          status: 'approved',
          admin_note: '事前登録により即時自動解放',
          processed_at: new Date().toISOString()
        });

        const label = TYPE_LABELS[preType] || preType;
        const instantMsg = nextMax === -1
          ? `ご注文を確認しました！「${label}」を即時解放し、イベントを無制限に作成できるようになりました！`
          : `ご注文を確認しました！「${label}」を即時解放し、イベント上限が ${nextMax} 枠になりました！`;

        return res.status(200).json({
          success: true,
          instant: true,
          max_books: nextMax,
          message: instantMsg
        });
      }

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

      // 管理者へ承認待ちメール通知（万一メール送信に失敗しても申請自体は成功扱い）
      try {
        await sendAdminEmailNotification({
          orderId,
          licenseType,
          orgName: org.name || '',
          requesterName: profile.display_name || ''
        });
      } catch (mailErr) {
        console.error('[redeem-license] Admin email notification failed:', mailErr);
      }

      return res.status(200).json({
        success: true,
        request: created,
        message: '申請を受け付けました！確認後、自動的にイベント枠が解放されます。'
      });
    }

    // --- POST (2): シリアルコード直接適用 ---
    const rawCode = String(body.code || '').trim().toUpperCase();
    if (!rawCode) {
      return res.status(400).json({ error: 'ライセンスコードを入力してください。' });
    }

    const { data: keyRow, error: keyErr } = await supabase
      .from('license_keys')
      .select('*')
      .eq('code', rawCode)
      .maybeSingle();

    if (keyErr) throw keyErr;
    if (!keyRow) {
      return res.status(404).json({ error: '無効なライセンスコードです。入力内容をご確認ください。' });
    }
    if (keyRow.is_used) {
      return res.status(400).json({ error: 'このライセンスコードはすでに使用済みです。' });
    }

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

    const { error: updErr } = await supabase
      .from('organizations')
      .update({ max_books: nextMax })
      .eq('id', profile.org_id);

    if (updErr) {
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
    return res.status(500).json({ error: '処理に失敗しました: ' + err.message });
  }
};
