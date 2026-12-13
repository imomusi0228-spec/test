const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const PROFILE_NOTE_ID = '__guest_profile__';

// Vercel Serverless Function:
//   GET  /api/guest-profile?book_id=UUID&name=VRC名   -> ゲスト自身の公開プロフィールのみ取得（キャスト専用メモは一切返さない）
//   POST /api/guest-profile                           -> ゲスト自身の公開プロフィール・アイコンを登録/更新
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

  const supabase = createClient(supabaseUrl, supabaseKey);

  try {
    if (req.method === 'GET') {
      const { book_id, name } = req.query;
      if (!book_id) {
        return res.status(400).json({ error: 'book_id が必要です。' });
      }

      // 手帳名を取得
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
        return res.status(200).json({ book_name: book.name, found: false });
      }

      const profileNote = (target.notes || []).find(n => n && n.id === PROFILE_NOTE_ID);

      return res.status(200).json({
        book_name: book.name,
        found: true,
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
        avatar_data = ''
      } = req.body || {};

      if (!book_id) {
        return res.status(400).json({ error: 'book_id が指定されていません。' });
      }
      const trimmedVrc = (vrc_name || '').trim();
      const trimmedName = (display_name || trimmedVrc).trim();
      if (!trimmedVrc) {
        return res.status(400).json({ error: 'VRChat名を入力してください。' });
      }

      // アイコンデータのサイズ・形式チェック (最大 90KB)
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
      const profileEntry = {
        id: PROFILE_NOTE_ID,
        date: nowIso.split('T')[0],
        content: '',
        bio: (guest_bio || '').trim().slice(0, 600),
        avatar: safeAvatar,
        updated_at: nowIso
      };

      if (target) {
        // キャスト専用メモは一切壊さず、__guest_profile__ エントリだけを更新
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

        return res.status(200).json({ success: true, visit_count: target.visit_count || 1, updated: true });
      } else {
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

        return res.status(200).json({ success: true, visit_count: 1, updated: false });
      }
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[guest-profile API Error]:', err);
    return res.status(500).json({ error: 'サーバーエラーが発生しました: ' + err.message });
  }
};
