const { createClient } = require('@supabase/supabase-js');

// Vercel Serverless Function: GET /api/udon/casts?book_id=手帳UUID&token=UDON_TOKEN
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
    const { data: book, error: bookErr } = await supabase
      .from('books')
      .select('id, udon_token')
      .eq('id', book_id)
      .maybeSingle();

    if (bookErr || !book || !book.udon_token || book.udon_token !== String(token).trim()) {
      return res.status(403).send('Access denied: invalid book_id or token.');
    }

    const { data: casts, error } = await supabase
      .from('guests')
      .select('name')
      .eq('book_id', book_id)
      .eq('is_cast', true)
      .eq('is_active_today', true);

    if (error) throw error;

    if (!casts || casts.length === 0) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('none');
    }

    const castNames = casts.map(c => c.name || 'Unknown').join('|');

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(castNames);

  } catch (err) {
    console.error(err);
    res.status(500).send(`Server API Error: ${err.message}`);
  }
};
