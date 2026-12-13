const { createClient } = require('@supabase/supabase-js');

// Vercel Cron / Keep-Alive Endpoint: GET /api/keepalive
// Supabase無料プランの7日間非アクティブによる自動一時停止（Paused）を防止する軽量ヘルスチェック
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({ ok: false, error: 'Supabase env vars missing' });
  }

  try {
    const supabase = createClient(supabaseUrl, supabaseKey);
    // 最小負荷のクエリでDBアクティビティを維持
    const { error } = await supabase
      .from('books')
      .select('id')
      .limit(1);

    if (error) {
      return res.status(500).json({ ok: false, error: error.message, timestamp: new Date().toISOString() });
    }

    return res.status(200).json({
      ok: true,
      message: 'Supabase keep-alive ping succeeded',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message, timestamp: new Date().toISOString() });
  }
};
