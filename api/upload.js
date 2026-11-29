var crypto = require('crypto');
var path   = require('path');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }
  if (req.method !== 'POST')    { res.status(405).json({ error: 'Method not allowed' }); return; }

  var SUPABASE_URL         = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  var SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
  var SUPABASE_BUCKET      = process.env.SUPABASE_BUCKET || 'cloudzone';

  var missing = [];
  if (!SUPABASE_URL) missing.push('SUPABASE_URL');
  if (!SUPABASE_SERVICE_KEY) missing.push('SUPABASE_SERVICE_KEY');
  if (missing.length) {
    res.status(500).json({ error: 'ยังไม่ได้ตั้งค่า: ' + missing.join(', ') + ' — ไปตั้งใน Vercel Dashboard > Settings > Environment Variables แล้ว Redeploy' });
    return;
  }

  var body = await new Promise(function(resolve, reject) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end',  function()  { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });

  var data;
  try { data = JSON.parse(body); }
  catch(e) { res.status(400).json({ error: 'JSON parse error: ' + e.message }); return; }

  var action   = data.action || 'single';
  var fileName = data.name   || 'upload';
  var fileType = data.type   || 'application/octet-stream';
  var expiry   = data.expiry || '';
  var folder   = (data.folder || 'uploads').replace(/\.\./g, '').replace(/^\/+|\/+$/g, '') || 'uploads';

  var authHdr = { 'Authorization': 'Bearer ' + SUPABASE_SERVICE_KEY, 'apikey': SUPABASE_SERVICE_KEY };

  function encPath(p) { return p.split('/').map(encodeURIComponent).join('/'); }

  function makeStoragePath() {
    var ext      = path.extname(fileName).toLowerCase();
    var baseName = path.basename(fileName, ext)
      .replace(/[^a-zA-Z0-9ก-๙._\-() ]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .substring(0, 150) || 'file';
    return folder + '/' + baseName + '_' + crypto.randomBytes(3).toString('hex') + ext;
  }

  function publicInfo(storagePath, expiryMs) {
    var host  = req.headers['x-forwarded-host'] || req.headers['host'] || '';
    var proto = req.headers['x-forwarded-proto'] || 'https';
    return {
      url: (host ? proto + '://' + host : '') + '/' + storagePath,
      raw_url: SUPABASE_URL + '/storage/v1/object/public/' + SUPABASE_BUCKET + '/' + storagePath,
      path: storagePath,
      name: fileName,
      mime: fileType,
      expires_at: expiryMs ? new Date(Date.now() + expiryMs).toISOString() : null,
    };
  }

  async function writeMeta(storagePath, expiryMs) {
    var metaBuffer = Buffer.from(JSON.stringify({
      original_name: fileName, storage_path: storagePath,
      uploaded_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + expiryMs).toISOString(),
    }));
    try {
      await fetch(SUPABASE_URL + '/storage/v1/object/' + SUPABASE_BUCKET + '/' + encPath(storagePath + '.meta.json'), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json', 'x-upsert': 'true' }, authHdr),
        body: metaBuffer,
      });
    } catch(_) {}
  }

  // ── ขั้นที่ 1: ขอ signed upload URL (ให้เบราว์เซอร์อัปตรงเข้า Supabase ไม่ผ่าน Vercel) ──
  if (action === 'sign') {
    var storagePath = makeStoragePath();
    var sr;
    try {
      sr = await fetch(SUPABASE_URL + '/storage/v1/object/upload/sign/' + SUPABASE_BUCKET + '/' + encPath(storagePath), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json', 'x-upsert': 'true' }, authHdr),
        body: '{}',
      });
    } catch(err) { res.status(502).json({ error: 'เชื่อมต่อ Supabase ไม่ได้: ' + err.message }); return; }

    var sj = await sr.json().catch(function(){ return {}; });
    if (!sr.ok || !sj.url) {
      var msg = sj.message || ('Supabase ' + sr.status);
      if (sr.status === 401 || sr.status === 403) msg = 'SUPABASE_SERVICE_KEY ไม่ถูกต้องหรือไม่มีสิทธิ์';
      if (sr.status === 404) msg = 'ไม่พบ bucket "' + SUPABASE_BUCKET + '" — สร้าง bucket ใน Supabase ก่อน';
      res.status(502).json({ error: msg }); return;
    }
    // sj.url เป็น path แบบ /object/upload/sign/...?token=...
    var rel = sj.url;
    var uploadUrl = rel.indexOf('http') === 0 ? rel
      : SUPABASE_URL + (rel.indexOf('/storage/v1') === 0 ? '' : '/storage/v1') + rel;

    res.status(200).json({ success: true, uploadUrl: uploadUrl, path: storagePath });
    return;
  }

  // ── ขั้นที่ 3: อัปเสร็จแล้ว → สร้าง meta (ถ้าตั้งวันหมดอายุ) และส่งลิงก์กลับ ──
  if (action === 'finish') {
    var fp = String(data.path || '').replace(/\.\./g, '').replace(/^\/+/, '');
    if (!fp) { res.status(400).json({ error: 'Missing path' }); return; }
    var expMs = parseExpiry(expiry);
    if (expMs) await writeMeta(fp, expMs);
    var info = publicInfo(fp, expMs);
    info.success = true;
    res.status(200).json(info);
    return;
  }

  // ── แบบเดิม: ส่งไฟล์ base64 ผ่านเซิฟเวอร์ (ใช้ได้เฉพาะไฟล์เล็ก < ~3MB) ──
  var fileBase64 = data.file || '';
  if (!fileBase64) { res.status(400).json({ error: 'ไม่พบข้อมูลไฟล์' }); return; }

  var legacyPath = makeStoragePath();
  var upRes;
  try {
    upRes = await fetch(SUPABASE_URL + '/storage/v1/object/' + SUPABASE_BUCKET + '/' + encPath(legacyPath), {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': fileType, 'x-upsert': 'true' }, authHdr),
      body: Buffer.from(fileBase64, 'base64'),
    });
  } catch(err) {
    res.status(502).json({ error: 'เชื่อมต่อ Supabase ไม่ได้: ' + err.message }); return;
  }
  if (!upRes.ok) {
    var e = await upRes.json().catch(function(){ return {}; });
    var m = e.message || ('Supabase ' + upRes.status);
    if (upRes.status === 401 || upRes.status === 403) m = 'SUPABASE_SERVICE_KEY ไม่ถูกต้องหรือไม่มีสิทธิ์';
    if (upRes.status === 404) m = 'ไม่พบ bucket "' + SUPABASE_BUCKET + '" — สร้าง bucket ใน Supabase ก่อน';
    res.status(502).json({ error: m }); return;
  }
  var lm = parseExpiry(expiry);
  if (lm) await writeMeta(legacyPath, lm);
  var out = publicInfo(legacyPath, lm);
  out.success = true;
  res.status(200).json(out);
};

function parseExpiry(e) {
  var map = {'1h':3600000,'3h':10800000,'6h':21600000,'12h':43200000,'1d':86400000,'2d':172800000,'3d':259200000,'4d':345600000,'5d':432000000,'6d':518400000,'1w':604800000,'2w':1209600000,'3w':1814400000,'1mo':2592000000,'2mo':5184000000,'3mo':7776000000,'4mo':10368000000,'5mo':12960000000,'6mo':15552000000,'1y':31536000000};
  return map[e] || null;
}
