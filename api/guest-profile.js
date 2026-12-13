const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const PROFILE_NOTE_ID = '__guest_profile__';

function generateEditPin() {
  return String(crypto.randomInt(100000, 1000000));
}

// Vercel Serverless Function:
//   GET  /api/guest-profile?book_id=UUID&name=VRC名&pin=6桁コード
//        -> パスコード一致時のみ既存プロフィールを返却（未一致時は X/Discord ID 等を一切返さない）
//   POST /api/guest-profile
//        -> 初回登録時に6桁の編集用パスコードを発行、2回目以降の更新時はパスコード一致を必須化
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({ error: 'Database environment variables are not configured.' });
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  try {
    if (req.method === 'GET') {
      const { book_id, name, pin } = req.query;
      if (!book_id) {
        return res.status(400).json({ error: 'book_id が必要です。' });
      }

      const { data: book, error: bookErr } = await supabase
        .from('books')
        .select('id, name')
        .eq('id', book_id)
        .single();

      if (bookErr || !book) {
        return res.status(404).json({ error: '指定された手帳が見つかりません。' });
      }

      if (!name || !name.trim()) {
        return res.status(200).json({ book_name: book.name, found: false });
      }

      const nameLower = name.trim().toLowerCase();
      const { data: guests, error: gErr } = await supabase
        .from('guests')
        .select('id, name, pronunciation, vrc_name, x_id, discord_id, visit_count, notes')
        .eq('book_id', book_id);

      if (gErr) throw gErr;

      const target = (guests || []).find(g =>
        (g.vrc_name && g.vrc_name.toLowerCase() === nameLower) ||
        (g.name && g.name.toLowerCase() === nameLower)
      );

      if (!target) {
        return res.status(200).json({ book_name: book.name, found: false, has_pin: false });
      }

      const profileNote = (target.notes || []).find(n => n && n.id === PROFILE_NOTE_ID);
      const storedPin = profileNote && profileNote.edit_pin ? String(profileNote.edit_pin) : '';

      // なりすまし・個人情報漏洩防止: パスコード未一致の場合は詳細を一切返さない
      if (!storedPin) {
        return res.status(200).json({
          book_name: book.name,
          found: true,
          has_pin: false,
          pin_required: false
        });
      }

      const providedPin = String(pin || '').trim();
      if (!providedPin || providedPin !== storedPin) {
        return res.status(200).json({
          book_name: book.name,
          found: true,
          has_pin: true,
          pin_required: true
        });
      }

      return res.status(200).json({
        book_name: book.name,
        found: true,
        has_pin: true,
        pin_required: false,
        profile: {
          display_name: target.name || '',
          pronunciation: target.pronunciation || '',
          vrc_name: target.vrc_name || target.name || '',
          x_id: target.x_id || '',
          discord_id: target.discord_id || '',
          visit_count: target.visit_count || 1,
          guest_bio: profileNote ? (profileNote.bio || '') : '',
          avatar_data: profileNote ? (profileNote.avatar || '') : ''
        }
      });
    }

    if (req.method === 'POST') {
      const {
        book_id,
        vrc_name,
        display_name,
        pronunciation = '',
        x_id = '',
        discord_id = '',
        guest_bio = '',
        avatar_data = '',
        edit_pin = ''
      } = req.body || {};

      if (!book_id) {
        return res.status(400).json({ error: 'book_id が指定されていません。' });
      }
      const trimmedVrc = (vrc_name || '').trim();
      const trimmedName = (display_name || trimmedVrc).trim();
      if (!trimmedVrc) {
        return res.status(400).json({ error: 'VRChat名を入力してください。' });
      }

      let safeAvatar = '';
      if (avatar_data && typeof avatar_data === 'string') {
        if (!avatar_data.startsWith('data:image/jpeg;base64,') && !avatar_data.startsWith('data:image/png;base64,') && !avatar_data.startsWith('data:image/webp;base64,')) {
          return res.status(400).json({ error: '対応していない画像形式です。' });
        }
        if (avatar_data.length > 95000) {
          return res.status(400).json({ error: 'アイコン画像のサイズが大きすぎます。' });
        }
        safeAvatar = avatar_data;
      }

      const { data: book, error: bookErr } = await supabase
        .from('books')
        .select('id, org_id')
        .eq('id', book_id)
        .single();

      if (bookErr || !book) {
        return res.status(404).json({ error: '指定された手帳が見つかりません。' });
      }

      const { data: existingGuests, error: selErr } = await supabase
        .from('guests')
        .select('*')
        .eq('book_id', book_id);

      if (selErr) throw selErr;

      const vrcLower = trimmedVrc.toLowerCase();
      const target = (existingGuests || []).find(g =>
        (g.vrc_name && g.vrc_name.toLowerCase() === vrcLower) ||
        (g.name && g.name.toLowerCase() === vrcLower)
      );

      const nowIso = new Date().toISOString();

      if (target) {
        const existingProfile = (target.notes || []).find(n => n && n.id === PROFILE_NOTE_ID);
        const storedPin = existingProfile && existingProfile.edit_pin ? String(existingProfile.edit_pin) : '';

        if (storedPin && String(edit_pin || '').trim() !== storedPin) {
          return res.status(403).json({
            error: '編集用パスコード（6桁）が一致しません。初回登録時のコードを入力してください。',
            pin_required: true
          });
        }

        const activePin = storedPin || generateEditPin();
        const profileEntry = {
          id: PROFILE_NOTE_ID,
          date: nowIso.split('T')[0],
          content: '',
          bio: (guest_bio || '').trim().slice(0, 600),
          avatar: safeAvatar || (existingProfile ? (existingProfile.avatar || '') : ''),
          edit_pin: activePin,
          updated_at: nowIso
        };

        const otherNotes = (target.notes || []).filter(n => n && n.id !== PROFILE_NOTE_ID);
        otherNotes.unshift(profileEntry);

        const updatePayload = {
          name: trimmedName,
          pronunciation: (pronunciation || '').trim(),
          vrc_name: trimmedVrc,
          x_id: (x_id || '').trim(),
          discord_id: (discord_id || '').trim(),
          notes: otherNotes
        };

        const { error: updErr } = await supabase
          .from('guests')
          .update(updatePayload)
          .eq('id', target.id);

        if (updErr) throw updErr;

        return res.status(200).json({
          success: true,
          visit_count: target.visit_count || 1,
          updated: true,
          edit_pin: activePin
        });
      } else {
        const newPin = generateEditPin();
        const profileEntry = {
          id: PROFILE_NOTE_ID,
          date: nowIso.split('T')[0],
          content: '',
          bio: (guest_bio || '').trim().slice(0, 600),
          avatar: safeAvatar,
          edit_pin: newPin,
          updated_at: nowIso
        };

        const newGuest = {
          id: crypto.randomUUID(),
          book_id: book_id,
          name: trimmedName,
          pronunciation: (pronunciation || '').trim(),
          vrc_name: trimmedVrc,
          x_id: (x_id || '').trim(),
          discord_id: (discord_id || '').trim(),
          first_visit: nowIso,
          last_visit: nowIso,
          visit_count: 1,
          tags: ['新規'],
          characteristics: '',
          notes: [profileEntry]
        };

        const { error: insErr } = await supabase
          .from('guests')
          .insert(newGuest);

        if (insErr) throw insErr;

        return res.status(200).json({
          success: true,
          visit_count: 1,
          updated: false,
          edit_pin: newPin
        });
      }
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[guest-profile API Error]:', err);
    return res.status(500).json({ error: 'サーバーエラーが発生しました: ' + err.message });
  }
};
