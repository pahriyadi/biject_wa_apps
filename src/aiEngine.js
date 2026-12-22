const config = require('./config');
const { checkCustomerRateLimit } = require('./rateLimit');
const {
  getPool,
  getTenantWithPlan,
  isTenantActive,
  getUsage,
  incrementUsage,
  generateOrderCode,
  getActiveShippingPartners,
  getAiConfig,
  upsertCustomer,
} = require('./db');

function effectivePrice(product) {
  const base = Number(product?.price || 0);
  const disc = Number(product?.discount_price || 0);
  if (disc > 0 && disc < base) return disc;
  return base;
}

function parseVariantsList(variantsJson) {
  const arr = safeJsonParse(variantsJson, []);
  return Array.isArray(arr) ? arr.filter((v) => String(v || '').trim()) : [];
}

function formatRupiah(amount) {
  const n = Number(amount || 0);
  return 'Rp' + n.toLocaleString('id-ID');
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizePhoneFromJid(jid) {
  if (!jid) return '-';
  return String(jid).split('@')[0].replace(/[^\d+]/g, '') || jid;
}

function normalizePaymentMethod(text) {
  const lower = String(text || '').toLowerCase().trim();
  if (lower === '1' || lower.includes('transfer') || lower.includes('tf') || lower.includes('bank')) {
    return 'Transfer Bank';
  }
  if (lower === '2' || lower.includes('qris') || lower.includes('scan') || lower.includes('ewallet')) {
    return 'QRIS';
  }
  if (lower === '3' || lower.includes('cod') || lower.includes('bayar di tempat') || lower.includes('ditempat')) {
    return 'COD';
  }
  return null;
}

async function getActiveProducts(tenantId) {
  const db = getPool();
  const [rows] = await db.query(
    `SELECT id, name, sku, price, discount_price, variants_json, stock, unit, description
     FROM products
     WHERE tenant_id = ? AND is_active = 1
     ORDER BY name ASC
     LIMIT 100`,
    [tenantId]
  );
  return rows;
}

async function getConversation(tenantId, customerJid, customerName) {
  const db = getPool();
  const [rows] = await db.query(
    'SELECT * FROM conversations WHERE tenant_id = ? AND customer_jid = ? LIMIT 1',
    [tenantId, customerJid]
  );
  if (rows.length > 0) {
    const conv = rows[0];
    return {
      ...conv,
      cart: safeJsonParse(conv.cart_json, []),
      checkout: safeJsonParse(conv.checkout_json, {}),
    };
  }
  await db.query(
    `INSERT INTO conversations (tenant_id, customer_jid, customer_name, step, cart_json, checkout_json)
     VALUES (?, ?, ?, 'idle', '[]', '{}')`,
    [tenantId, customerJid, customerName || null]
  );
  return {
    tenant_id: tenantId,
    customer_jid: customerJid,
    customer_name: customerName || null,
    step: 'idle',
    cart: [],
    checkout: {},
  };
}

async function saveConversation(tenantId, customerJid, { customerName, step, cart, checkout, lastMessage, lastRole }) {
  const db = getPool();
  await db.query(
    `UPDATE conversations
     SET customer_name = COALESCE(?, customer_name),
         step = ?,
         cart_json = ?,
         checkout_json = ?,
         last_message = ?,
         last_role = ?
     WHERE tenant_id = ? AND customer_jid = ?`,
    [
      customerName || null,
      step || 'idle',
      JSON.stringify(cart || []),
      JSON.stringify(checkout || {}),
      String(lastMessage || '').slice(0, 1000),
      lastRole || 'user',
      tenantId,
      customerJid,
    ]
  );
}

function buildCatalogText(tenant, products) {
  if (!products.length) {
    return `Saat ini katalog *${tenant.name}* belum memiliki produk aktif. Silakan ketik *5* untuk menghubungi admin.`;
  }
  const lines = [`*Katalog ${tenant.name}*`];
  products.slice(0, 30).forEach((p, idx) => {
    const stockNote = p.stock > 0 ? `Stok: ${p.stock} ${p.unit}` : 'Stok habis';
    const eff = effectivePrice(p);
    const priceLabel = eff < Number(p.price)
      ? `~${formatRupiah(p.price)}~ *${formatRupiah(eff)}*`
      : `${formatRupiah(eff)}`;
    lines.push(`${idx + 1}. *${p.name}* : ${priceLabel}/${p.unit} (${stockNote})`);
    const variants = parseVariantsList(p.variants_json);
    if (variants.length > 0) {
      lines.push(`   Varian: ${variants.join(', ')}`);
    }
    if (p.description) {
      lines.push(`   ${String(p.description).slice(0, 80)}`);
    }
  });
  lines.push('');
  lines.push('Untuk memesan, ketik contoh: *pesan 2 [nama produk]* atau ketik *checkout* bila keranjang sudah terisi.');
  return lines.join('\n');
}

function buildCartText(cart) {
  if (!cart.length) {
    return 'Keranjang Anda masih kosong. Ketik *1* untuk melihat katalog produk.';
  }
  let total = 0;
  const lines = ['*Keranjang Belanja Anda:*'];
  cart.forEach((item, idx) => {
    const subtotal = item.price * item.qty;
    total += subtotal;
    lines.push(`${idx + 1}. ${item.name} x${item.qty} ${item.unit} = ${formatRupiah(subtotal)}`);
  });
  lines.push(`*Subtotal: ${formatRupiah(total)}*`);
  return lines.join('\n');
}

function getStoreHoursStatus(tenant) {
  const openTime = String(tenant.open_time || '').trim();
  const closeTime = String(tenant.close_time || '').trim();
  const tz = tenant.timezone || 'Asia/Makassar';
  if (!openTime || !closeTime || !/^\d{2}:\d{2}$/.test(openTime) || !/^\d{2}:\d{2}$/.test(closeTime)) {
    return { configured: false, isOpen: true, label: null };
  }

  let nowHHMM = '';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const h = parts.find((p) => p.type === 'hour')?.value || '00';
    const m = parts.find((p) => p.type === 'minute')?.value || '00';
    nowHHMM = `${h}:${m}`;
  } catch {
    const d = new Date();
    nowHHMM = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  const toMin = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  const nowMin = toMin(nowHHMM);
  const openMin = toMin(openTime);
  const closeMin = toMin(closeTime);
  const isOpen = openMin <= closeMin
    ? nowMin >= openMin && nowMin < closeMin
    : nowMin >= openMin || nowMin < closeMin;

  const tzLabel = tz === 'Asia/Jakarta' ? 'WIB' : tz === 'Asia/Jayapura' ? 'WIT' : 'WITA';
  const days = tenant.open_days ? `${tenant.open_days}, ` : '';
  return {
    configured: true,
    isOpen,
    label: `${days}${openTime} - ${closeTime} ${tzLabel}`,
    tzLabel,
  };
}

function buildFallbackMenu(tenant) {
  const greeting = tenant.welcome_message
    ? tenant.welcome_message.trim()
    : `Halo! Selamat datang di *${tenant.name}*.`;
  const hours = getStoreHoursStatus(tenant);
  const lines = [greeting];

  if (hours.configured) {
    lines.push('');
    if (hours.isOpen) {
      lines.push(`Status toko: *BUKA* (${hours.label})`);
    } else {
      lines.push(`Status toko: *TUTUP* (Buka: ${hours.label})`);
      if (tenant.closed_message) {
        lines.push(tenant.closed_message.trim());
      } else {
        lines.push('Pesanan tetap bisa dicatat dan akan kami proses saat toko buka.');
      }
    }
  }

  lines.push(
    '',
    'Silakan pilih menu (balas angka):',
    '*1.* Daftar Produk & Harga',
    '*2.* Lihat Keranjang & Checkout',
    '*3.* Cara Order & Info Pembayaran',
    '*4.* Cek Status Pesanan',
    '*5.* Hubungi Admin Toko'
  );
  if (tenant.shipping_info) {
    lines.push('', `*Info Pengiriman:* ${tenant.shipping_info}`);
  }
  if (tenant.social_link) {
    lines.push(`Link/Maps: ${tenant.social_link}`);
  }
  return lines.join('\n');
}

function mergeCartItem(cart, product, qty) {
  const cleanQty = Math.max(1, Math.min(999, parseInt(qty, 10) || 1));
  const next = [...cart];
  const existingIdx = next.findIndex((item) => item.product_id === product.id);
  const unitPrice = effectivePrice(product);
  if (existingIdx >= 0) {
    const newQty = next[existingIdx].qty + cleanQty;
    next[existingIdx] = {
      ...next[existingIdx],
      price: unitPrice,
      qty: product.stock > 0 ? Math.min(newQty, product.stock) : newQty,
    };
  } else {
    next.push({
      product_id: product.id,
      name: product.name,
      unit: product.unit || 'pcs',
      price: unitPrice,
      qty: product.stock > 0 ? Math.min(cleanQty, product.stock) : cleanQty,
    });
  }
  return next;
}

function findProductsInMessage(text, products) {
  const lower = String(text || '').toLowerCase();
  const matched = [];
  for (const p of products) {
    const pName = String(p.name || '').toLowerCase().trim();
    if (!pName) continue;
    if (lower.includes(pName)) {
      const escaped = pName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const qtyBefore = lower.match(new RegExp(`(\\d+)\\s*(?:pcs|buah|bungkus|bks|box|pack|kg|gr|botol|btl|porsi)?\\s*${escaped}`));
      const qtyAfter = lower.match(new RegExp(`${escaped}\\s*(?:x|\\*)?\\s*(\\d+)`));
      const qty = qtyBefore ? parseInt(qtyBefore[1], 10) : qtyAfter ? parseInt(qtyAfter[1], 10) : 1;
      matched.push({ product: p, qty: Math.max(1, qty || 1) });
    }
  }
  return matched;
}

async function createOrderFromState(tenant, customerJid, customerName, cart, checkout) {
  const db = getPool();
  const orderCode = await generateOrderCode(tenant.id);
  let total = 0;

  // Re-verify prices from DB so totals are always accurate.
  const verifiedItems = [];
  for (const item of cart) {
    const [pRows] = await db.query(
      'SELECT id, name, price, discount_price, stock, unit FROM products WHERE id = ? AND tenant_id = ? LIMIT 1',
      [item.product_id, tenant.id]
    );
    const dbProd = pRows[0];
    const unitPrice = dbProd ? effectivePrice(dbProd) : Number(item.price || 0);
    const qty = Math.max(1, parseInt(item.qty, 10) || 1);
    const subtotal = unitPrice * qty;
    total += subtotal;
    verifiedItems.push({
      product_id: dbProd ? dbProd.id : item.product_id,
      name: dbProd ? dbProd.name : item.name,
      unit: dbProd ? dbProd.unit : item.unit || 'pcs',
      price: unitPrice,
      qty,
      subtotal,
    });

    if (dbProd && dbProd.stock > 0) {
      const newStock = Math.max(0, dbProd.stock - qty);
      await db.query('UPDATE products SET stock = ? WHERE id = ?', [newStock, dbProd.id]);
    }
  }

  const paymentMethod = checkout.payment_method || 'Transfer Bank';
  const status = paymentMethod === 'COD' ? 'pending' : 'awaiting_payment';
  const recipientName = checkout.customer_name || customerName || 'Pelanggan';
  const phone = checkout.customer_phone || normalizePhoneFromJid(customerJid);
  const address = checkout.address || '-';

  await db.query(
    `INSERT INTO orders
      (order_code, tenant_id, customer_jid, customer_name, customer_phone, address, payment_method, items_json, total_amount, notes, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderCode,
      tenant.id,
      customerJid,
      recipientName,
      phone,
      address,
      paymentMethod,
      JSON.stringify(verifiedItems),
      total,
      checkout.notes || null,
      status,
    ]
  );
  await upsertCustomer(tenant.id, customerJid, recipientName, 'order');

  const lines = [
    `*Pesanan Berhasil Dibuat!*`,
    `Kode Order: *${orderCode}*`,
    `Penerima: ${recipientName}`,
    `Alamat: ${address}`,
    `Metode Bayar: *${paymentMethod}*`,
    '',
    '*Rincian:*',
  ];
  verifiedItems.forEach((it) => {
    lines.push(`- ${it.name} x${it.qty} ${it.unit} (${formatRupiah(it.subtotal)})`);
  });
  lines.push('');
  lines.push(`*Total: ${formatRupiah(total)}*`);

  if (paymentMethod === 'COD') {
    lines.push('');
    lines.push('Pesanan COD Anda segera diproses oleh admin toko. Terima kasih!');
  } else {
    lines.push('');
    if (tenant.payment_info) {
      lines.push(`*Info Pembayaran:*\n${tenant.payment_info}`);
    } else {
      lines.push('Admin toko akan segera menginformasikan nomor rekening pembayaran.');
    }
    lines.push('');
    lines.push('Setelah transfer/bayar, silakan *kirim foto bukti pembayaran* ke chat ini agar kami verifikasi.');
  }

  const adminLines = [
    `*PESANAN BARU MASUK*`,
    `Kode Order: *${orderCode}*`,
    `Penerima: ${recipientName}`,
    `No. Pembeli: ${phone}`,
    `Alamat: ${address}`,
    `Metode Bayar: *${paymentMethod}*`,
    `Status: ${paymentMethod === 'COD' ? 'Pending (COD)' : 'Menunggu Pembayaran'}`,
    '',
    '*Rincian:*',
    ...verifiedItems.map((it) => `- ${it.name} x${it.qty} ${it.unit} (${formatRupiah(it.subtotal)})`),
    '',
    `*Total: ${formatRupiah(total)}*`,
  ];

  return {
    orderCode,
    paymentMethod,
    total,
    replyText: lines.join('\n'),
    adminNotifyText: adminLines.join('\n'),
    sendQris: paymentMethod === 'QRIS' && Boolean(tenant.qris_file),
  };
}

function parseCheckoutForm(text) {
  const result = {
    customer_name: null,
    address: null,
    payment_method: null,
  };
  const raw = String(text || '').trim();
  if (!raw) return result;

  // 1. Parse labeled fields (e.g., "Nama: Budi\nAlamat: Jl. Merdeka\nBayar: QRIS")
  const nameMatch = raw.match(/(?:^|\n|,)\s*(?:nama(?:\s*penerima)?)\s*[:=-]\s*([^\n,]+)/i);
  const addrMatch = raw.match(/(?:^|\n)\s*(?:alamat(?:\s*lengkap|\s*kirim)?)\s*[:=-]\s*([^\n]+)/i);
  const payMatch = raw.match(/(?:^|\n|,)\s*(?:(?:metode\s*)?(?:bayar|pembayaran))\s*[:=-]\s*([^\n,]+)/i);

  if (nameMatch) result.customer_name = nameMatch[1].trim();
  if (addrMatch) result.address = addrMatch[1].trim();
  if (payMatch) {
    const norm = normalizePaymentMethod(payMatch[1]);
    if (norm) result.payment_method = norm;
  }

  // 2. Fallback: 3 separate non-empty lines without labels
  if (!result.customer_name && !result.address && !result.payment_method) {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 3) {
      const maybePay = normalizePaymentMethod(lines[lines.length - 1]);
      if (maybePay) {
        result.customer_name = lines[0];
        result.address = lines.slice(1, -1).join(', ');
        result.payment_method = maybePay;
      }
    }
  }

  // 3. Fallback: keyword detection for payment method in short replies
  if (!result.payment_method && /\b(transfer|tf|qris|cod|bayar di tempat)\b/i.test(raw)) {
    result.payment_method = normalizePaymentMethod(raw);
  }

  return result;
}

function getMissingCheckoutFields(checkout) {
  const missing = [];
  if (!checkout.customer_name) missing.push('*Nama penerima*');
  if (!checkout.address) missing.push('*Alamat lengkap*');
  if (!checkout.payment_method) missing.push('*Metode bayar* (Transfer Bank / QRIS / COD)');
  return missing;
}

function buildCheckoutPrompt(step, cart, checkout) {
  if (step === 'awaiting_checkout_form') {
    const missing = getMissingCheckoutFields(checkout);
    const lines = [buildCartText(cart), ''];

    if (missing.length < 3 && missing.length > 0) {
      lines.push('Data yang masih kurang:');
      missing.forEach((m) => lines.push(`- ${m}`));
      lines.push('');
      if (checkout.customer_name) lines.push(`Nama: ${checkout.customer_name}`);
      if (checkout.address) lines.push(`Alamat: ${checkout.address}`);
      if (checkout.payment_method) lines.push(`Bayar: ${checkout.payment_method}`);
      lines.push('');
      lines.push('Silakan balas data yang kurang di atas (boleh langsung 1 pesan).');
      return lines.join('\n');
    }

    lines.push('Untuk langsung checkout, silakan balas *1 pesan* dengan format:');
    lines.push('```');
    lines.push('Nama: ');
    lines.push('Alamat: ');
    lines.push('Bayar: Transfer Bank / QRIS / COD');
    lines.push('```');
    lines.push('Atau ketik *BATAL* untuk membatalkan.');
    return lines.join('\n');
  }
  return buildCartText(cart);
}

async function callGeminiIntent({ tenant, products, conv, messageText }) {
  const aiCfg = await getAiConfig();
  if (!aiCfg.apiKey) return null;

  const catalogLines = products.slice(0, 40).map((p) => {
    const eff = effectivePrice(p);
    const discNote = eff < Number(p.price) ? ` (promo dari ${p.price})` : '';
    const variants = parseVariantsList(p.variants_json);
    const varNote = variants.length ? ` | varian:${variants.join('/')}` : '';
    return `- id:${p.id} | nama:${p.name} | harga:${eff}${discNote}${varNote} | stok:${p.stock} ${p.unit} | desk:${(p.description || '').slice(0, 60)}`;
  });

  const hours = getStoreHoursStatus(tenant);
  const localShipping = await getActiveShippingPartners().catch(() => ({ enabled: false, partners: [] }));
  const localShipText = localShipping.enabled && localShipping.partners.length
    ? 'Mitra jasa kirim daerah tersedia: ' + localShipping.partners.map((sp) => `${sp.name}${sp.coverage_area ? ' (' + sp.coverage_area + ')' : ''}${sp.base_fee > 0 ? ' mulai ' + formatRupiah(sp.base_fee) : ''}${sp.fee_note ? ' - ' + sp.fee_note : ''}`).join('; ')
    : '';
  const systemPrompt = [
    `Anda adalah asisten chatbot WhatsApp untuk toko UMKM "${tenant.name}".`,
    tenant.store_description ? `Deskripsi toko: ${tenant.store_description}` : '',
    tenant.ai_persona ? `Gaya bahasa/persona toko: ${tenant.ai_persona}` : 'Gaya bahasa: ramah, sopan, singkat, dan membantu dalam Bahasa Indonesia.',
    tenant.store_address ? `Lokasi toko: ${tenant.store_address}` : '',
    hours.configured
      ? `Jam operasional: ${hours.label}. Status SAAT INI: ${hours.isOpen ? 'BUKA' : 'TUTUP'}${!hours.isOpen && tenant.closed_message ? ` (catatan tutup: ${tenant.closed_message})` : ''}.`
      : '',
    tenant.shipping_info ? `Info pengiriman/ongkir: ${tenant.shipping_info}` : '',
    localShipText,
    Number(tenant.min_order_amount) > 0 ? `Minimal belanja: ${formatRupiah(tenant.min_order_amount)}` : '',
    tenant.social_link ? `Link/Sosmed/Maps toko: ${tenant.social_link}` : '',
    tenant.payment_info ? `Info pembayaran: ${tenant.payment_info}` : '',
    '',
    'Katalog produk toko (gunakan data ini saja, jangan mengarang harga atau produk):',
    catalogLines.length ? catalogLines.join('\n') : '(Belum ada produk aktif)',
    '',
    `Keranjang pembeli saat ini: ${JSON.stringify(conv.cart || [])}`,
    `Step checkout saat ini: ${conv.step}`,
    '',
    'Tugas Anda: pahami pesan pembeli dan kembalikan JSON murni TANPA markdown dengan format:',
    '{',
    '  "intent": "greeting|browse_catalog|product_inquiry|add_to_cart|view_cart|clear_cart|checkout_start|shipping_info|order_status|complaint|human_handoff|other",',
    '  "items": [{"product_id": number, "qty": number}],',
    '  "customer_name": string|null,',
    '  "address": string|null,',
    '  "payment_method": "Transfer Bank"|"QRIS"|"COD"|null,',
    '  "reply": "balasan singkat dan jelas untuk pembeli (maks 4 kalimat, jangan mengarang total akhir)"',
    '}',
  ]
    .filter(Boolean)
    .join('\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(aiCfg.model)}:generateContent`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': aiCfg.apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: messageText }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 350,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) return null;

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned);
}

async function handleOrderStatusQuery(tenantId, customerJid, messageText) {
  const db = getPool();
  const codeMatch = String(messageText || '').toUpperCase().match(/ORD-\d{8}-\d+/);
  let rows;
  if (codeMatch) {
    [rows] = await db.query(
      'SELECT order_code, status, total_amount, payment_method, created_at FROM orders WHERE tenant_id = ? AND order_code = ? LIMIT 1',
      [tenantId, codeMatch[0]]
    );
  } else {
    [rows] = await db.query(
      'SELECT order_code, status, total_amount, payment_method, created_at FROM orders WHERE tenant_id = ? AND customer_jid = ? ORDER BY created_at DESC LIMIT 3',
      [tenantId, customerJid]
    );
  }

  if (!rows.length) {
    return 'Belum ditemukan pesanan Anda. Jika Anda punya kode order (contoh: *ORD-20261221-001*), silakan ketik kode tersebut.';
  }

  const statusLabel = {
    pending: 'Pending (Diproses)',
    awaiting_payment: 'Menunggu Pembayaran',
    awaiting_verification: 'Menunggu Verifikasi Bukti',
    paid: 'Lunas (Siap Dikemas)',
    shipped: 'Sedang Dikirim',
    completed: 'Selesai',
    cancelled: 'Dibatalkan',
  };

  const lines = ['*Status Pesanan Anda:*'];
  rows.forEach((o) => {
    lines.push(`- *${o.order_code}* | ${formatRupiah(o.total_amount)} | ${statusLabel[o.status] || o.status}`);
  });
  return lines.join('\n');
}

async function handlePaymentProof(tenantId, customerJid, proofFileRelativePath) {
  const db = getPool();
  const [rows] = await db.query(
    `SELECT id, order_code, total_amount
     FROM orders
     WHERE tenant_id = ? AND customer_jid = ? AND status IN ('awaiting_payment', 'pending')
     ORDER BY created_at DESC
     LIMIT 1`,
    [tenantId, customerJid]
  );

  if (!rows.length) {
    return {
      replyText:
        'Terima kasih atas gambarnya. Saat ini belum ada pesanan aktif yang menunggu pembayaran dari nomor Anda. Jika ingin bantuan admin, ketik *5*.',
      sendQris: false,
      usedAi: false,
    };
  }

  const order = rows[0];
  await db.query(
    `UPDATE orders SET status = 'awaiting_verification', proof_file = ? WHERE id = ?`,
    [proofFileRelativePath, order.id]
  );
  await incrementUsage(tenantId, false);

  const buyerPhone = normalizePhoneFromJid(customerJid);
  const adminNotifyText = [
    `*BUKTI PEMBAYARAN MASUK*`,
    `Kode Order: *${order.order_code}*`,
    `Dari Pembeli: ${buyerPhone}`,
    `Total: *${formatRupiah(order.total_amount)}*`,
    `Status diubah menjadi: *Menunggu Verifikasi*`,
    '',
    'Silakan cek foto bukti terlampir atau buka Dashboard > Pesanan Masuk untuk verifikasi.',
  ].join('\n');

  return {
    replyText: `Bukti pembayaran untuk order *${order.order_code}* (${formatRupiah(order.total_amount)}) sudah kami terima dan berstatus *Menunggu Verifikasi*. Admin toko akan segera mengecek. Terima kasih!`,
    adminNotifyText,
    orderCode: order.order_code,
    sendQris: false,
    usedAi: false,
  };
}

async function handleIncomingMessage({ tenantId, customerJid, customerName, messageText }) {
  const text = String(messageText || '').trim().slice(0, 1500);
  if (!text) {
    return { replyText: null, sendQris: false, usedAi: false };
  }

  const rate = checkCustomerRateLimit(tenantId, customerJid);
  if (!rate.allowed) {
    return { replyText: null, sendQris: false, usedAi: false, skipped: 'rate_limited' };
  }

  const tenant = await getTenantWithPlan(tenantId);
  if (!isTenantActive(tenant)) {
    return { replyText: null, sendQris: false, usedAi: false, skipped: 'inactive_tenant' };
  }
  if (tenant.auto_reply_enabled !== undefined && Number(tenant.auto_reply_enabled) === 0) {
    return { replyText: null, sendQris: false, usedAi: false, skipped: 'auto_reply_disabled' };
  }

  const products = await getActiveProducts(tenantId);
  const conv = await getConversation(tenantId, customerJid, customerName);
  const lower = text.toLowerCase();

  // Global cancel command
  if (lower === 'batal' || lower === 'cancel' || lower === 'reset') {
    await saveConversation(tenantId, customerJid, {
      customerName,
      step: 'idle',
      cart: [],
      checkout: {},
      lastMessage: text,
      lastRole: 'user',
    });
    await incrementUsage(tenantId, false);
    return {
      replyText: 'Keranjang dan proses checkout sudah dibatalkan. Ketik *menu* kapan saja untuk mulai kembali.',
      sendQris: false,
      usedAi: false,
    };
  }

  // One-shot checkout form handler (also gracefully handles legacy step names)
  const isCheckoutStep =
    conv.step === 'awaiting_checkout_form' ||
    conv.step === 'awaiting_name' ||
    conv.step === 'awaiting_address' ||
    conv.step === 'awaiting_payment' ||
    conv.step === 'awaiting_confirm';

  if (isCheckoutStep) {
    const parsed = parseCheckoutForm(text);
    const nextCheckout = {
      ...conv.checkout,
      ...(parsed.customer_name ? { customer_name: parsed.customer_name } : {}),
      ...(parsed.address ? { address: parsed.address } : {}),
      ...(parsed.payment_method ? { payment_method: parsed.payment_method } : {}),
    };

    // If still missing fields and AI is available, let Gemini extract natural language details
    const aiCfgForm = await getAiConfig();
    let usedAiForForm = false;
    if (getMissingCheckoutFields(nextCheckout).length > 0 && aiCfgForm.configured && Number(tenant.allow_ai) === 1) {
      const usageCheck = await getUsage(tenantId);
      if (Number(usageCheck.ai_replies) < Number(tenant.max_ai_replies)) {
        try {
          const aiForm = await callGeminiIntent({ tenant, products, conv: { ...conv, checkout: nextCheckout }, messageText: text });
          if (aiForm) {
            if (aiForm.customer_name && !nextCheckout.customer_name) nextCheckout.customer_name = String(aiForm.customer_name).trim();
            if (aiForm.address && !nextCheckout.address) nextCheckout.address = String(aiForm.address).trim();
            if (aiForm.payment_method && !nextCheckout.payment_method) {
              const norm = normalizePaymentMethod(aiForm.payment_method);
              if (norm) nextCheckout.payment_method = norm;
            }
            usedAiForForm = true;
          }
        } catch {
          // ignore and fall back to asking missing fields
        }
      }
    }

    const missing = getMissingCheckoutFields(nextCheckout);
    if (missing.length === 0) {
      const orderResult = await createOrderFromState(tenant, customerJid, customerName, conv.cart, nextCheckout);
      await saveConversation(tenantId, customerJid, {
        customerName,
        step: 'idle',
        cart: [],
        checkout: {},
        lastMessage: text,
        lastRole: 'user',
      });
      await incrementUsage(tenantId, usedAiForForm);
      return {
        replyText: orderResult.replyText,
        adminNotifyText: orderResult.adminNotifyText,
        sendQris: orderResult.sendQris,
        qrisFile: tenant.qris_file,
        orderCode: orderResult.orderCode,
        usedAi: usedAiForForm,
      };
    }

    await saveConversation(tenantId, customerJid, {
      customerName,
      step: 'awaiting_checkout_form',
      cart: conv.cart,
      checkout: nextCheckout,
      lastMessage: text,
      lastRole: 'user',
    });
    await incrementUsage(tenantId, usedAiForForm);
    return {
      replyText: buildCheckoutPrompt('awaiting_checkout_form', conv.cart, nextCheckout),
      sendQris: false,
      usedAi: usedAiForForm,
    };
  }

  // Quick numeric / exact menu commands (always work even when AI quota is exhausted)
  if (lower === 'menu' || lower === 'help' || lower === 'halo menu') {
    await incrementUsage(tenantId, false);
    return { replyText: buildFallbackMenu(tenant), sendQris: false, usedAi: false };
  }
  if (lower === '1' || lower === 'katalog' || lower === 'daftar produk') {
    await incrementUsage(tenantId, false);
    return { replyText: buildCatalogText(tenant, products), sendQris: false, usedAi: false };
  }
  if (lower === '2' || lower === 'keranjang') {
    await incrementUsage(tenantId, false);
    const suffix = conv.cart.length && Number(tenant.allow_checkout) === 1
      ? '\n\nKetik *checkout* untuk melanjutkan pemesanan, atau *batal* untuk mengosongkan keranjang.'
      : '';
    return { replyText: buildCartText(conv.cart) + suffix, sendQris: false, usedAi: false };
  }
  if (lower === '3' || lower === 'cara order') {
    await incrementUsage(tenantId, false);
    const info = [
      `*Cara Order di ${tenant.name}:*`,
      '1. Lihat katalog (ketik *1*).',
      '2. Pesan barang (contoh: *pesan 2 nama produk*).',
      '3. Ketik *checkout* lalu isi nama, alamat, dan metode bayar.',
      '4. Jika Transfer/QRIS, kirim foto bukti bayar ke chat ini.',
    ];
    if (tenant.payment_info) {
      info.push('', '*Info Pembayaran:*', tenant.payment_info);
    }
    return { replyText: info.join('\n'), sendQris: false, usedAi: false };
  }
  if (lower === '4' || lower.includes('cek order') || /ord-\d{8}-\d+/i.test(text)) {
    await incrementUsage(tenantId, false);
    const reply = await handleOrderStatusQuery(tenantId, customerJid, text);
    return { replyText: reply, sendQris: false, usedAi: false };
  }
  if (lower === '5' || lower === 'admin' || lower === 'hubungi admin') {
    await incrementUsage(tenantId, false);
    const phone = tenant.store_phone || tenant.wa_number || 'admin toko ini';
    return {
      replyText: `Pesan Anda sudah diteruskan ke admin *${tenant.name}*. Mohon tunggu balasan admin (${phone}).`,
      sendQris: false,
      usedAi: false,
    };
  }
  if (lower === 'checkout' || lower === 'pesan sekarang') {
    if (Number(tenant.allow_checkout) !== 1) {
      await incrementUsage(tenantId, false);
      return {
        replyText: 'Fitur checkout otomatis belum aktif di paket toko ini. Silakan ketik *5* untuk memesan melalui admin.',
        sendQris: false,
        usedAi: false,
      };
    }
    if (!conv.cart.length) {
      await incrementUsage(tenantId, false);
      return {
        replyText: 'Keranjang Anda masih kosong. Ketik *1* untuk melihat katalog, lalu kirim pesan produk yang ingin dibeli.',
        sendQris: false,
        usedAi: false,
      };
    }
    const cartSubtotal = conv.cart.reduce((sum, it) => sum + Number(it.price || 0) * Number(it.qty || 0), 0);
    if (Number(tenant.min_order_amount) > 0 && cartSubtotal < Number(tenant.min_order_amount)) {
      await incrementUsage(tenantId, false);
      return {
        replyText: `Minimal belanja di *${tenant.name}* adalah *${formatRupiah(tenant.min_order_amount)}*. Subtotal keranjang Anda saat ini ${formatRupiah(cartSubtotal)}. Silakan tambah produk dulu ya!`,
        sendQris: false,
        usedAi: false,
      };
    }
    await saveConversation(tenantId, customerJid, {
      customerName,
      step: 'awaiting_checkout_form',
      cart: conv.cart,
      checkout: conv.checkout,
      lastMessage: text,
      lastRole: 'user',
    });
    await incrementUsage(tenantId, false);
    return {
      replyText: buildCheckoutPrompt('awaiting_checkout_form', conv.cart, conv.checkout),
      sendQris: false,
      usedAi: false,
    };
  }

  // Decide whether we can use AI Mode (Gemini)
  const aiCfgMain = await getAiConfig();
  const usage = await getUsage(tenantId);
  const canUseAi =
    aiCfgMain.configured &&
    Number(tenant.allow_ai) === 1 &&
    Number(usage.ai_replies) < Number(tenant.max_ai_replies);

  if (canUseAi) {
    try {
      const ai = await callGeminiIntent({ tenant, products, conv, messageText: text });
      if (ai && typeof ai === 'object') {
        let nextCart = [...conv.cart];
        let nextCheckout = { ...conv.checkout };
        let nextStep = conv.step || 'idle';

        if (ai.intent === 'clear_cart') {
          nextCart = [];
          nextCheckout = {};
          nextStep = 'idle';
        }

        if (Array.isArray(ai.items) && ai.items.length > 0) {
          for (const reqItem of ai.items) {
            const prod = products.find((p) => Number(p.id) === Number(reqItem.product_id));
            if (prod) {
              nextCart = mergeCartItem(nextCart, prod, reqItem.qty || 1);
            }
          }
        }

        if (ai.customer_name) nextCheckout.customer_name = ai.customer_name;
        if (ai.address) nextCheckout.address = ai.address;
        if (ai.payment_method) {
          const norm = normalizePaymentMethod(ai.payment_method);
          if (norm) nextCheckout.payment_method = norm;
        }

        let replyText = ai.reply || buildFallbackMenu(tenant);

        if (ai.intent === 'browse_catalog') {
          replyText = buildCatalogText(tenant, products);
        } else if (ai.intent === 'order_status') {
          replyText = await handleOrderStatusQuery(tenantId, customerJid, text);
        } else if (
          (ai.intent === 'checkout_start' || ai.intent === 'add_to_cart') &&
          nextCart.length > 0 &&
          Number(tenant.allow_checkout) === 1
        ) {
          if (ai.intent === 'checkout_start' || (nextCheckout.address && nextCheckout.customer_name)) {
            if (getMissingCheckoutFields(nextCheckout).length === 0) {
              const orderResult = await createOrderFromState(tenant, customerJid, customerName, nextCart, nextCheckout);
              await saveConversation(tenantId, customerJid, {
                customerName,
                step: 'idle',
                cart: [],
                checkout: {},
                lastMessage: text,
                lastRole: 'user',
              });
              await incrementUsage(tenantId, true);
              return {
                replyText: orderResult.replyText,
                adminNotifyText: orderResult.adminNotifyText,
                sendQris: orderResult.sendQris,
                qrisFile: tenant.qris_file,
                orderCode: orderResult.orderCode,
                usedAi: true,
                intent: 'order_created',
              };
            }
            nextStep = 'awaiting_checkout_form';
            replyText = buildCheckoutPrompt('awaiting_checkout_form', nextCart, nextCheckout);
          } else {
            replyText = `${buildCartText(nextCart)}\n\nKetik *checkout* jika sudah siap memesan, atau tambah produk lain.`;
          }
        } else if (ai.intent === 'view_cart') {
          replyText = buildCartText(nextCart) + (nextCart.length ? '\n\nKetik *checkout* untuk melanjutkan.' : '');
        }

        await saveConversation(tenantId, customerJid, {
          customerName,
          step: nextStep,
          cart: nextCart,
          checkout: nextCheckout,
          lastMessage: text,
          lastRole: 'user',
        });
        await incrementUsage(tenantId, true);
        return { replyText, sendQris: false, usedAi: true, intent: ai.intent };
      }
    } catch (err) {
      console.warn(`[AI] Tenant ${tenantId} fallback ke non-AI:`, err.message);
    }
  }

  // Fallback Non-AI Mode: simple product matcher + interactive menu
  const matched = findProductsInMessage(text, products);
  if (matched.length > 0 && Number(tenant.allow_checkout) === 1) {
    let nextCart = [...conv.cart];
    for (const m of matched) {
      nextCart = mergeCartItem(nextCart, m.product, m.qty);
    }
    await saveConversation(tenantId, customerJid, {
      customerName,
      step: 'idle',
      cart: nextCart,
      checkout: conv.checkout,
      lastMessage: text,
      lastRole: 'user',
    });
    await incrementUsage(tenantId, false);
    return {
      replyText: `Produk ditambahkan ke keranjang.\n\n${buildCartText(nextCart)}\n\nKetik *checkout* untuk lanjut mengisi alamat & pembayaran, atau *batal* untuk mengosongkan.`,
      sendQris: false,
      usedAi: false,
    };
  }

  await incrementUsage(tenantId, false);
  return {
    replyText: buildFallbackMenu(tenant),
    sendQris: false,
    usedAi: false,
  };
}

module.exports = {
  formatRupiah,
  handleIncomingMessage,
  handlePaymentProof,
};
