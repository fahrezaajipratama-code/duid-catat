// ============================================================
// NERACA CLOUD — Telegram Bot (Cloudflare Worker)
// Gratis 100.000 req/hari, tanpa credit card
// ============================================================
//
// SETUP:
//   1. Buka workers.cloudflare.com → buat akun gratis
//   2. New Worker → paste seluruh kode ini → Save
//   3. Settings → Variables → tambah secrets:
//        TELEGRAM_BOT_TOKEN  = token dari BotFather
//        FIREBASE_PROJECT_ID = keuangan-bf4a5
//        FIREBASE_CLIENT_EMAIL = ... (dari service account JSON)
//        FIREBASE_PRIVATE_KEY  = ... (dari service account JSON)
//   4. Catat URL worker (misal: neraca-bot.username.workers.dev)
//   5. Set webhook Telegram:
//      https://api.telegram.org/botTOKEN/setWebhook?url=https://neraca-bot.username.workers.dev
// ============================================================

// ── Firestore REST ────────────────────────────────────────────

async function getFirestoreToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const header  = btoa(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  const payload = btoa(JSON.stringify({
    iss: env.FIREBASE_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600
  })).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');

  // Import private key
  const pemBody = env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n').replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\n/g, '');
  const binaryKey = Uint8Array.from(atob(pemBody), c => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', binaryKey.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );

  // Sign JWT
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, data);
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  const jwt = `${header}.${payload}.${sigB64}`;

  // Exchange JWT for access token
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })
  });
  const data2 = await resp.json();
  return data2.access_token;
}

function fsVal(v) {
  if (!v) return null;
  if (v.stringValue  !== undefined) return v.stringValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.doubleValue  !== undefined) return Number(v.doubleValue);
  if (v.booleanValue !== undefined) return v.booleanValue;
  if (v.arrayValue)  return (v.arrayValue.values || []).map(fsVal);
  if (v.mapValue)    return fsFields(v.mapValue.fields || {});
  return null;
}
function fsFields(fields) {
  const obj = {};
  for (const [k, v] of Object.entries(fields || {})) obj[k] = fsVal(v);
  return obj;
}
function toFsVal(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string')  return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number')  return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  if (Array.isArray(val))       return { arrayValue: { values: val.map(toFsVal) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) fields[k] = toFsVal(v);
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}
function toFsFields(obj) {
  const f = {};
  for (const [k, v] of Object.entries(obj)) f[k] = toFsVal(v);
  return f;
}

async function fsQuery(token, projectId, col) {
  const r = await fetch(
    `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${col}`,
    { headers: { Authorization: 'Bearer ' + token } }
  );
  const data = await r.json();
  return (data.documents || []).map(d => ({
    id: d.name.split('/').pop(),
    ...fsFields(d.fields)
  }));
}

async function fsAdd(token, projectId, col, obj) {
  return fetch(
    `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${col}`,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: toFsFields(obj) })
    }
  );
}

// ── Utils ─────────────────────────────────────────────────────

function formatRupiah(n) {
  return 'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
}
function todayISO() {
  return new Date().toISOString().slice(0, 10);
}
function findAccount(accounts, keyword) {
  if (!keyword) return null;
  const kw = keyword.toLowerCase().trim();
  return (
    accounts.find(a => a.name.toLowerCase() === kw) ||
    accounts.find(a => a.name.toLowerCase().includes(kw)) ||
    accounts.find(a => kw.includes(a.name.toLowerCase()))
  );
}
function parseJumlah(str) {
  str = (str || '').toLowerCase().replace(/\./g, '').replace(/,/g, '');
  if (str.endsWith('jt')) return parseFloat(str) * 1_000_000;
  if (str.endsWith('rb')) return parseFloat(str) * 1_000;
  return parseInt(str, 10) || 0;
}

// ── Parser perintah ───────────────────────────────────────────

function parseCommand(text) {
  const raw   = (text || '').trim().toLowerCase().replace(/^\//, '');
  const clean = raw.replace(/@\S+/, '').trim();
  const [rawCmd, ...rest] = clean.split(/\s+/);

  if (['saldo','ceksaldo'].includes(clean))          return { type:'saldo', rawCmd };
  if (['bantuan','help','start','menu'].includes(clean)) return { type:'bantuan', rawCmd };
  if (['harini','hariini','today'].includes(clean))  return { type:'harini', rawCmd };

  const masuk = clean.match(/^masuk\s+(\d[\d.,]*(?:jt|rb)?)\s+(\S+)(?:\s+(.+))?$/);
  if (masuk) return { type:'masuk', rawCmd, jumlah:parseJumlah(masuk[1]), rekening1:masuk[2], keterangan:masuk[3]||'' };

  const keluar = clean.match(/^keluar\s+(\d[\d.,]*(?:jt|rb)?)\s+(\S+)(?:\s+(.+))?$/);
  if (keluar) return { type:'keluar', rawCmd, jumlah:parseJumlah(keluar[1]), rekening1:keluar[2], keterangan:keluar[3]||'' };

  const transfer = clean.match(/^transfer\s+(\d[\d.,]*(?:jt|rb)?)\s+(\S+)\s+(\S+)(?:\s+(.+))?$/);
  if (transfer) return { type:'transfer', rawCmd, jumlah:parseJumlah(transfer[1]), rekening1:transfer[2], rekening2:transfer[3], keterangan:transfer[4]||'' };

  return { type:'unknown', rawCmd: rawCmd || clean, raw: text };
}

// ── Kirim pesan Telegram ──────────────────────────────────────

async function tgSend(token, chatId, text) {
  return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' })
  });
}

// ── Handlers ──────────────────────────────────────────────────

async function handleSaldo(accounts, fsToken, projectId) {
  const txList = await fsQuery(fsToken, projectId, 'transactions');
  const lines = accounts.map(acc => {
    let bal = Number(acc.initialBalance) || 0;
    txList.forEach(t => {
      if (t.tipe==='masuk'    && t.tujuanId===acc.id) bal += Number(t.jumlah);
      if (t.tipe==='keluar'   && t.sumberId===acc.id) bal -= Number(t.jumlah);
      if (t.tipe==='transfer') {
        if (t.sumberId===acc.id) bal -= Number(t.jumlah);
        if (t.tujuanId===acc.id) bal += Number(t.jumlah);
      }
    });
    return { name: acc.name, bal };
  });
  const total = lines.reduce((s, l) => s + l.bal, 0);
  return `💰 *Saldo Rekening*\n\n${lines.map(l=>`• ${l.name}: *${formatRupiah(l.bal)}*`).join('\n')}\n\n*Total: ${formatRupiah(total)}*`;
}

async function handleHarini(fsToken, projectId) {
  const today = todayISO();
  const txList = (await fsQuery(fsToken, projectId, 'transactions')).filter(t => t.tanggal === today);
  if (!txList.length) return `📅 Tidak ada transaksi hari ini (${today}).`;
  const lines = txList.map(t => {
    const icon = t.tipe==='masuk' ? '✅' : t.tipe==='keluar' ? '🔴' : '🔁';
    const rek  = t.tipe==='masuk' ? t.tujuanLabel : t.tipe==='keluar' ? t.sumberLabel : `${t.sumberLabel}→${t.tujuanLabel}`;
    return `${icon} ${t.tipe} ${formatRupiah(t.jumlah)} (${rek})${t.keterangan ? ' — '+t.keterangan : ''}`;
  });
  return `📅 *Transaksi Hari Ini (${today})*\n\n${lines.join('\n')}`;
}

function handleBantuan(accounts, customCmds) {
  const rek = accounts.map(a => a.name.toLowerCase()).join(', ');
  let msg = `🤖 *Neraca Cloud Bot*\n\n*Perintah tersedia:*\n\n` +
    `✅ /masuk \`<jumlah> <rekening> [ket]\`\nContoh: /masuk 500000 bca gaji\n\n` +
    `🔴 /keluar \`<jumlah> <rekening> [ket]\`\nContoh: /keluar 25000 gopay makan\n\n` +
    `🔁 /transfer \`<jumlah> <dari> <ke>\`\nContoh: /transfer 1jt bca gopay\n\n` +
    `💰 /saldo — cek saldo semua rekening\n` +
    `📅 /harini — transaksi hari ini\n` +
    `📖 /bantuan — menu ini\n`;
  if (customCmds.length) {
    msg += `\n*Perintah Custom:*\n` + customCmds.map(c => `• /${c.perintah}`).join('\n');
  }
  msg += `\n\nRekening: ${rek || '(belum ada)'}`;
  return msg;
}

async function handleMasuk(cmd, accounts, fsToken, projectId) {
  const acc = findAccount(accounts, cmd.rekening1);
  if (!acc) return `❌ Rekening *${cmd.rekening1}* tidak ditemukan.\nTersedia: ${accounts.map(a=>a.name).join(', ')}`;
  if (cmd.jumlah <= 0) return `❌ Jumlah tidak valid.`;
  await fsAdd(fsToken, projectId, 'transactions', {
    tipe:'masuk', jumlah:cmd.jumlah, tanggal:todayISO(), kategori:'Lainnya',
    sumberType:'eksternal', sumberId:'', sumberLabel:'Telegram Bot',
    tujuanType:'akun', tujuanId:acc.id, tujuanLabel:acc.name,
    keterangan:cmd.keterangan, viaBot:true, createdAt:new Date().toISOString()
  });
  return `✅ *Uang masuk dicatat!*\nJumlah: *${formatRupiah(cmd.jumlah)}*\nRekening: *${acc.name}*${cmd.keterangan?'\nKet: '+cmd.keterangan:''}`;
}

async function handleKeluar(cmd, accounts, fsToken, projectId) {
  const acc = findAccount(accounts, cmd.rekening1);
  if (!acc) return `❌ Rekening *${cmd.rekening1}* tidak ditemukan.\nTersedia: ${accounts.map(a=>a.name).join(', ')}`;
  if (cmd.jumlah <= 0) return `❌ Jumlah tidak valid.`;
  await fsAdd(fsToken, projectId, 'transactions', {
    tipe:'keluar', jumlah:cmd.jumlah, tanggal:todayISO(), kategori:'Lainnya',
    sumberType:'akun', sumberId:acc.id, sumberLabel:acc.name,
    tujuanType:'eksternal', tujuanId:'', tujuanLabel:cmd.keterangan?cmd.keterangan.split(' ')[0]:'Lainnya',
    keterangan:cmd.keterangan, viaBot:true, createdAt:new Date().toISOString()
  });
  return `🔴 *Pengeluaran dicatat!*\nJumlah: *${formatRupiah(cmd.jumlah)}*\nRekening: *${acc.name}*${cmd.keterangan?'\nKet: '+cmd.keterangan:''}`;
}

async function handleTransfer(cmd, accounts, fsToken, projectId) {
  const dari = findAccount(accounts, cmd.rekening1);
  const ke   = findAccount(accounts, cmd.rekening2);
  if (!dari) return `❌ Rekening asal *${cmd.rekening1}* tidak ditemukan.`;
  if (!ke)   return `❌ Rekening tujuan *${cmd.rekening2}* tidak ditemukan.`;
  if (dari.id === ke.id) return `❌ Rekening asal dan tujuan tidak boleh sama.`;
  if (cmd.jumlah <= 0)   return `❌ Jumlah tidak valid.`;
  await fsAdd(fsToken, projectId, 'transactions', {
    tipe:'transfer', jumlah:cmd.jumlah, tanggal:todayISO(), kategori:'Transfer Antar Rekening',
    sumberType:'akun', sumberId:dari.id, sumberLabel:dari.name,
    tujuanType:'akun', tujuanId:ke.id, tujuanLabel:ke.name,
    keterangan:cmd.keterangan, viaBot:true, createdAt:new Date().toISOString()
  });
  return `🔁 *Transfer dicatat!*\nJumlah: *${formatRupiah(cmd.jumlah)}*\nDari: *${dari.name}* → Ke: *${ke.name}*${cmd.keterangan?'\nKet: '+cmd.keterangan:''}`;
}

// ── Main Handler ──────────────────────────────────────────────

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return new Response('Neraca Cloud Telegram Bot OK', { status: 200 });
    }

    try {
      const body   = await request.json();
      const msg    = body.message || body.edited_message;
      if (!msg || !msg.text) return new Response('ok');

      const chatId = msg.chat.id;
      const text   = msg.text.trim();
      const senderName = msg.from?.first_name || msg.from?.username || 'Kamu';

      const tgToken   = env.TELEGRAM_BOT_TOKEN;
      const projectId = env.FIREBASE_PROJECT_ID || 'keuangan-bf4a5';

      if (!tgToken) {
        console.error('TELEGRAM_BOT_TOKEN tidak diset!');
        return new Response('ok');
      }

      const fsToken    = await getFirestoreToken(env);
      const accounts   = await fsQuery(fsToken, projectId, 'accounts');
      const customCmds = await fsQuery(fsToken, projectId, 'bot_commands');
      const cmd        = parseCommand(text);

      // Cek perintah custom dulu
      const custom = customCmds.find(c => c.perintah === cmd.rawCmd);
      if (custom) {
        const HARI = ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'];
        const now  = new Date();
        const txList = await fsQuery(fsToken, projectId, 'transactions');
        const total  = accounts.reduce((s, acc) => {
          let bal = Number(acc.initialBalance) || 0;
          txList.forEach(t => {
            if (t.tipe==='masuk'    && t.tujuanId===acc.id) bal+=Number(t.jumlah);
            if (t.tipe==='keluar'   && t.sumberId===acc.id) bal-=Number(t.jumlah);
            if (t.tipe==='transfer'){
              if (t.sumberId===acc.id) bal-=Number(t.jumlah);
              if (t.tujuanId===acc.id) bal+=Number(t.jumlah);
            }
          });
          return s + bal;
        }, 0);
        const reply = custom.respons
          .replace(/\{nama\}/g, senderName)
          .replace(/\{saldo\}/g, formatRupiah(total))
          .replace(/\{tanggal\}/g, now.toISOString().slice(0,10))
          .replace(/\{hari\}/g, HARI[now.getDay()]);
        await tgSend(tgToken, chatId, reply);
        return new Response('ok');
      }

      // Perintah bawaan
      let reply = '';
      switch (cmd.type) {
        case 'saldo':    reply = await handleSaldo(accounts, fsToken, projectId);    break;
        case 'harini':   reply = await handleHarini(fsToken, projectId);             break;
        case 'bantuan':  reply = handleBantuan(accounts, customCmds);               break;
        case 'masuk':    reply = await handleMasuk(cmd, accounts, fsToken, projectId);    break;
        case 'keluar':   reply = await handleKeluar(cmd, accounts, fsToken, projectId);   break;
        case 'transfer': reply = await handleTransfer(cmd, accounts, fsToken, projectId); break;
        default:
          reply = `❓ Perintah tidak dikenal: _${text}_\n\nKetik /bantuan untuk daftar perintah.`;
      }

      if (reply) await tgSend(tgToken, chatId, reply);
      return new Response('ok');

    } catch (err) {
      console.error('Worker error:', err.message, err.stack);
      return new Response('ok'); // selalu 200 ke Telegram
    }
  }
};
