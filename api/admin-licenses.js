const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');

const MAX_FINITE_SLOTS = 5;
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
// お嬢専用のシリアルコード一括発行＆BOOTH枠解放申請の1クリック承認API（X-Admin-Secret で保護）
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
      error: 'Vercelの環境変数「ADMIN_LICENSE_SECRET」が未設定です。'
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
      if (req.query && req.query.mode === 'requests') {
        const { data, error } = await supabase
          .from('license_requests')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200);

        if (error) throw error;
        return res.status(200).json({ success: true, requests: data || [] });
      }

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

      // --- テストメール送信 ---
      if (body.action === 'test_email') {
        const gmailUser = (process.env.GMAIL_USER || '').trim();
        const gmailPass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
        const notifyTo = (process.env.ADMIN_NOTIFY_TO || gmailUser).trim();

        if (!gmailUser || !gmailPass) {
          return res.status(400).json({
            error: 'Vercelの環境変数「GMAIL_USER」と「GMAIL_APP_PASSWORD」が未設定です。設定後に再デプロイしてからお試しください。'
          });
        }

        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: { user: gmailUser, pass: gmailPass }
        });

        await transporter.sendMail({
          from: `"VRC Cast Companion" <${gmailUser}>`,
          to: notifyTo,
          subject: '【VRC Cast Companion】承認待ちメール通知のテスト送信',
          text: 'このメールが届いていれば、BOOTH枠解放の承認待ち通知メールは正常に設定されています！\n\n管理画面: https://vrc-cast-companion.vercel.app/admin-licenses.html'
        });

        return res.status(200).json({
          success: true,
          message: `テストメールを ${notifyTo} 宛てに送信しました！受信トレイをご確認ください。`
        });
      }

      // --- 発行済みコードの即時修正（種別・メモ変更、使用済みなら該当組織の上限も自動再適用） ---
      if (body.action === 'update_key') {
        const code = String(body.code || '').trim().toUpperCase();
        const licenseType = String(body.license_type || '').trim();
        const memo = String(body.memo !== undefined ? body.memo : '').trim().slice(0, 120);

        if (!code) return res.status(400).json({ error: 'code が必要です。' });
        if (!PREFIX_MAP[licenseType]) return res.status(400).json({ error: '不正なライセンス種別です。' });

        const { data: existing, error: selErr } = await supabase
          .from('license_keys')
          .select('*')
          .eq('code', code)
          .maybeSingle();

        if (selErr) throw selErr;
        if (!existing) return res.status(404).json({ error: '対象のコードが見つかりません。' });

        const { error: updErr } = await supabase
          .from('license_keys')
          .update({ license_type: licenseType, memo })
          .eq('code', code);

        if (updErr) throw updErr;

        // もし既に使用済みのコードだった場合、適用先組織の上限も新しい種別に合わせて即補正
        let extraMsg = '';
        if (existing.is_used && existing.used_by_org_id) {
          let newMax = null;
          if (licenseType === 'unlimited') newMax = -1;
          else if (/^set_[2-5]$/.test(licenseType)) newMax = parseInt(licenseType.split('_')[1], 10);
          if (newMax !== null) {
            await supabase
              .from('organizations')
              .update({ max_books: newMax })
              .eq('id', existing.used_by_org_id);
            extraMsg = newMax === -1 ? '（適用済み店舗の上限も無制限へ即時補正しました）' : `（適用済み店舗の上限も ${newMax} 枠へ即時補正しました）`;
          }
        }

        return res.status(200).json({
          success: true,
          message: `コード ${code} を更新しました！${extraMsg}`
        });
      }

      // --- 発行済みコードの削除（未使用コードの取り消し用） ---
      if (body.action === 'delete_key') {
        const code = String(body.code || '').trim().toUpperCase();
        if (!code) return res.status(400).json({ error: 'code が必要です。' });

        const { data: existing, error: selErr } = await supabase
          .from('license_keys')
          .select('code, is_used')
          .eq('code', code)
          .maybeSingle();

        if (selErr) throw selErr;
        if (!existing) return res.status(404).json({ error: '対象のコードが見つかりません。' });
        if (existing.is_used) {
          return res.status(400).json({ error: 'すでに使用済みのコードは履歴保護のため削除できません（種別変更は可能です）。' });
        }

        const { error: delErr } = await supabase
          .from('license_keys')
          .delete()
          .eq('code', code);

        if (delErr) throw delErr;
        return res.status(200).json({ success: true, message: `未使用コード ${code} を削除しました。` });
      }

      // --- BOOTH注文番号の事前登録（購入者が入力した瞬間に待ち時間0秒で即時解放） ---
      if (body.action === 'preapprove_order') {
        const orderId = String(body.booth_order_id || '').trim().replace(/^#/, '');
        const licenseType = String(body.license_type || '').trim();
        const memo = String(body.memo || 'BOOTH事前登録').trim().slice(0, 120);

        if (!orderId || orderId.length < 4 || orderId.length > 40) {
          return res.status(400).json({ error: 'BOOTH注文番号を正しく入力してください。' });
        }
        if (!PREFIX_MAP[licenseType]) {
          return res.status(400).json({ error: '不正なライセンス種別です。' });
        }

        // すでに pending 申請が来ている場合は、そのまま即座に自動承認して枠解放！
        const { data: pendingReq } = await supabase
          .from('license_requests')
          .select('*')
          .eq('booth_order_id', orderId)
          .eq('status', 'pending')
          .maybeSingle();

        if (pendingReq) {
          const { data: org } = await supabase
            .from('organizations')
            .select('id, max_books')
            .eq('id', pendingReq.org_id)
            .single();

          if (org) {
            const currentMax = typeof org.max_books === 'number' ? org.max_books : 1;
            let nextMax = currentMax;
            if (licenseType === 'unlimited') nextMax = -1;
            else if (licenseType === 'add_1') nextMax = currentMax === -1 ? -1 : Math.min(MAX_FINITE_SLOTS, currentMax + 1);
            else if (/^set_[2-5]$/.test(licenseType)) {
              const target = parseInt(licenseType.split('_')[1], 10);
              nextMax = currentMax === -1 ? -1 : Math.max(currentMax, target);
            }

            await supabase
              .from('license_requests')
              .update({ status: 'approved', admin_note: memo, processed_at: new Date().toISOString() })
              .eq('id', pendingReq.id);
            await supabase
              .from('organizations')
              .update({ max_books: nextMax })
              .eq('id', pendingReq.org_id);

            return res.status(200).json({
              success: true,
              auto_approved: true,
              max_books: nextMax,
              message: `注文 #${orderId} は申請済みだったため、そのまま即時承認・枠解放しました！`
            });
          }
        }

        const preCode = `BOOTH-${orderId}`;
        const { data: existingKey } = await supabase
          .from('license_keys')
          .select('code, is_used')
          .eq('code', preCode)
          .maybeSingle();

        if (existingKey) {
          return res.status(200).json({
            success: true,
            already_registered: true,
            message: existingKey.is_used
              ? `注文 #${orderId} はすでに使用・解放済みです。`
              : `注文 #${orderId} はすでに事前登録済みです（購入者入力待ち）。`
          });
        }

        const { error: insErr } = await supabase
          .from('license_keys')
          .insert({
            code: preCode,
            license_type: licenseType,
            is_used: false,
            memo
          });

        if (insErr) throw insErr;
        return res.status(200).json({
          success: true,
          code: preCode,
          message: `注文 #${orderId} を事前登録しました！購入者がポータルで入力すると待ち時間0秒で即時解放されます。`
        });
      }

      // --- BOOTH申請の承認 / 却下 ---
      if (body.action === 'approve' || body.action === 'reject') {
        const requestId = String(body.request_id || '').trim();
        const adminNote = String(body.admin_note || '').trim().slice(0, 120);
        if (!requestId) {
          return res.status(400).json({ error: 'request_id が必要です。' });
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

        if (body.action === 'reject') {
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

      // --- シリアルコード一括発行 ---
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
