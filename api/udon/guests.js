const { createClient } = require('@supabase/supabase-js');

// Vercel Serverless Function: GET /api/udon/guests?book_id=手帳UUID&token=UDON_TOKEN
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return res.status(500).send('Database environment variables are not configured.');
  }

  const { book_id, token } = req.query;
  if (!book_id) {
    return res.status(400).send('Parameter "book_id" is required.');
  }
  if (!token) {
    return res.status(403).send('Access denied: valid token is required.');
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });

  try {
    // 1. 手帳の udon_token を厳密検証（ゲストURLの book_id だけでは取得不可）
    const { data: book, error: bookErr } = await supabase
      .from('books')
      .select('id, udon_token')
      .eq('id', book_id)
      .maybeSingle();

    if (bookErr || !book || !book.udon_token || book.udon_token !== String(token).trim()) {
      return res.status(403).send('Access denied: invalid book_id or token.');
    }

    const { data: guests, error } = await supabase
      .from('guests')
      .select('*')
      .eq('book_id', book_id);

    if (error) throw error;

    guests.sort((a, b) => {
      const timeA = a.last_visit || '';
      const timeB = b.last_visit || '';
      return timeB.localeCompare(timeA);
    });

    const today = new Date().toISOString().split('T')[0];

    const udonFormat = guests.map(g => {
      const gName = g.name || 'Unknown';
      const gDate = g.last_visit ? g.last_visit.split('T')[0].replace(/-/g, '/') : today.replace(/-/g, '/');
      let gComment = 'なし';
      const normalNotes = (g.notes || []).filter(n => n && n.id !== '__guest_profile__' && n.content);
      const profileNote = (g.notes || []).find(n => n && n.id === '__guest_profile__');
      if (normalNotes.length > 0) {
        const sortedNotes = [...normalNotes].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        gComment = sortedNotes[0].content.replace(/[|\n\r;]/g, ' ');
      } else if (profileNote && profileNote.bio) {
        gComment = ('[自己紹介] ' + profileNote.bio).replace(/[|\n\r;]/g, ' ');
      } else if (g.characteristics) {
        gComment = g.characteristics.replace(/[|\n\r;]/g, ' ');
      }
      const gVisits = g.visit_count || 1;
      const gTags = Array.isArray(g.tags) ? g.tags : [];
      const isAlert = gTags.some(t => /要注意|NG|出禁|警告|注意/i.test(String(t))) ? '1' : '0';
      return `${gName}|${gDate}|${gComment}|${gVisits}|${isAlert}`;
    }).join(';') + ';';

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(udonFormat);

  } catch (err) {
    console.error(err);
    res.status(500).send(`Server API Error: ${err.message}`);
  }
};
