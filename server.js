require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Firebase Admin Başlatma ───────────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  }),
});
const db = admin.firestore();

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(helmet());
app.use(express.json());
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || '*',
  methods: ['GET', 'POST'],
}));

// Rate limiting — dakikada max 60 istek
const limiter = rateLimit({ windowMs: 60_000, max: 60, message: { error: 'Çok fazla istek. Lütfen bekleyin.' } });
app.use(limiter);

// ── Firebase Token Doğrulama Middleware ───────────────────────────────────────
async function verifyFirebaseToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Yetkilendirme başlığı eksik.' });
  }
  const token = authHeader.split('Bearer ')[1];
  try {
    req.user = await admin.auth().verifyIdToken(token);
    next();
  } catch {
    res.status(401).json({ error: 'Geçersiz veya süresi dolmuş token.' });
  }
}

// ── Firestore Yardımcıları ────────────────────────────────────────────────────
async function saveToFirestore(uid, collection, data) {
  const batch = db.batch();
  data.forEach(item => {
    const ref = db.collection(`users/${uid}/${collection}`).doc(item.id?.toString() || db.collection('_').doc().id);
    batch.set(ref, { ...item, syncedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  });
  await batch.commit();
}

// ── TRENDYOL ─────────────────────────────────────────────────────────────────
const trendyolBase = 'https://api.trendyol.com/sapigw';
const trendyolAuth = () => Buffer.from(
  `${process.env.TRENDYOL_API_KEY}:${process.env.TRENDYOL_API_SECRET}`
).toString('base64');

// Trendyol: Siparişleri Çek
app.get('/api/trendyol/orders', verifyFirebaseToken, async (req, res) => {
  try {
    const { startDate, endDate, status = 'Created', size = 50 } = req.query;
    const params = {
      supplierId: process.env.TRENDYOL_SUPPLIER_ID,
      status,
      size,
      page: 0,
      ...(startDate && { startDate: new Date(startDate).getTime() }),
      ...(endDate && { endDate: new Date(endDate).getTime() }),
    };

    const { data } = await axios.get(
      `${trendyolBase}/suppliers/${process.env.TRENDYOL_SUPPLIER_ID}/orders`,
      { headers: { Authorization: `Basic ${trendyolAuth()}`, 'User-Agent': `${process.env.TRENDYOL_SUPPLIER_ID} - SelfIntegration` }, params }
    );

    const orders = (data.content || []).map(o => ({
      id: `trendyol_${o.orderNumber}`,
      orderNo: o.orderNumber,
      marketplace: 'Trendyol',
      date: new Date(o.orderDate).toISOString().split('T')[0],
      product: o.lines?.[0]?.productName || 'Çoklu Ürün',
      quantity: o.lines?.reduce((s, l) => s + l.quantity, 0) || 1,
      amount: o.totalPrice,
      status: mapTrendyolStatus(o.status),
      rawStatus: o.status,
    }));

    // Firestore'a kaydet
    if (orders.length > 0) await saveToFirestore(req.user.uid, 'orders', orders);

    res.json({ success: true, count: orders.length, orders });
  } catch (err) {
    console.error('Trendyol orders error:', err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

// Trendyol: Ürünleri / Stoku Çek
app.get('/api/trendyol/products', verifyFirebaseToken, async (req, res) => {
  try {
    const { data } = await axios.get(
      `${trendyolBase}/suppliers/${process.env.TRENDYOL_SUPPLIER_ID}/products`,
      {
        headers: { Authorization: `Basic ${trendyolAuth()}`, 'User-Agent': `${process.env.TRENDYOL_SUPPLIER_ID} - SelfIntegration` },
        params: { size: 100, page: 0, approved: true },
      }
    );

    const stocks = (data.content || []).map(p => ({
      id: `trendyol_${p.barcode || p.productCode}`,
      code: p.stockCode || p.barcode,
      name: p.title,
      category: p.categoryName || 'Trendyol',
      quantity: p.quantity || 0,
      price: p.salePrice || p.listPrice,
      minStock: 5,
      description: `Trendyol - ${p.productCode}`,
    }));

    if (stocks.length > 0) await saveToFirestore(req.user.uid, 'stocks', stocks);

    res.json({ success: true, count: stocks.length, stocks });
  } catch (err) {
    console.error('Trendyol products error:', err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

// Trendyol: Stok Güncelle
app.post('/api/trendyol/stock/update', verifyFirebaseToken, async (req, res) => {
  try {
    const { items } = req.body; // [{ barcode, quantity, salePrice }]
    const { data } = await axios.post(
      `${trendyolBase}/suppliers/${process.env.TRENDYOL_SUPPLIER_ID}/products/price-and-inventory`,
      { items },
      { headers: { Authorization: `Basic ${trendyolAuth()}`, 'User-Agent': `${process.env.TRENDYOL_SUPPLIER_ID} - SelfIntegration`, 'Content-Type': 'application/json' } }
    );
    res.json({ success: true, batchRequestId: data.batchRequestId });
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

function mapTrendyolStatus(s) {
  const map = { Created: 'Beklemede', Picking: 'Hazırlanıyor', Shipped: 'Kargoda', Delivered: 'Teslim Edildi', Cancelled: 'İptal' };
  return map[s] || s;
}

// ── HEPSİBURADA ──────────────────────────────────────────────────────────────
const hepsiBase = 'https://mpop.hepsiburada.com';
const hepsiAuth = () => Buffer.from(
  `${process.env.HEPSIBURADA_USERNAME}:${process.env.HEPSIBURADA_PASSWORD}`
).toString('base64');

app.get('/api/hepsiburada/orders', verifyFirebaseToken, async (req, res) => {
  try {
    const { data } = await axios.get(`${hepsiBase}/api/orders`, {
      headers: { Authorization: `Basic ${hepsiAuth()}`, Accept: 'application/json' },
      params: { size: 50, page: 0, status: 'New' },
    });

    const orders = (data.data || []).map(o => ({
      id: `hepsiburada_${o.orderNumber}`,
      orderNo: o.orderNumber,
      marketplace: 'Hepsiburada',
      date: new Date(o.orderDate).toISOString().split('T')[0],
      product: o.orderLines?.[0]?.productName || 'Çoklu Ürün',
      quantity: o.orderLines?.reduce((s, l) => s + l.quantity, 0) || 1,
      amount: parseFloat(o.totalPrice),
      status: mapHepsiStatus(o.status),
    }));

    if (orders.length > 0) await saveToFirestore(req.user.uid, 'orders', orders);

    res.json({ success: true, count: orders.length, orders });
  } catch (err) {
    console.error('Hepsiburada orders error:', err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

app.get('/api/hepsiburada/products', verifyFirebaseToken, async (req, res) => {
  try {
    const { data } = await axios.get(`${hepsiBase}/product/api/products/all-products-of-merchant`, {
      headers: { Authorization: `Basic ${hepsiAuth()}`, Accept: 'application/json' },
      params: { size: 100, page: 0 },
    });

    const stocks = (data.data || []).map(p => ({
      id: `hepsiburada_${p.merchantSku}`,
      code: p.merchantSku,
      name: p.name,
      category: 'Hepsiburada',
      quantity: p.availableStock || 0,
      price: p.price || 0,
      minStock: 5,
      description: `Hepsiburada - ${p.hepsiburadaSku}`,
    }));

    if (stocks.length > 0) await saveToFirestore(req.user.uid, 'stocks', stocks);

    res.json({ success: true, count: stocks.length, stocks });
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

function mapHepsiStatus(s) {
  const map = { New: 'Beklemede', Processing: 'Hazırlanıyor', Shipped: 'Kargoda', Delivered: 'Teslim Edildi', Cancelled: 'İptal' };
  return map[s] || s;
}

// ── N11 ──────────────────────────────────────────────────────────────────────
const n11Base = 'https://api.n11.com/ws';

app.get('/api/n11/orders', verifyFirebaseToken, async (req, res) => {
  try {
    // N11 SOAP/REST API
    const { data } = await axios.post(`${n11Base}/orderService/`, {
      auth: { appKey: process.env.N11_API_KEY, appSecret: process.env.N11_API_SECRET },
      pagingData: { currentPage: 0, pageSize: 50 },
      searchData: { status: 'New' },
    }, { headers: { 'Content-Type': 'application/json' } });

    const orders = (data.orderList?.order || []).map(o => ({
      id: `n11_${o.id}`,
      orderNo: o.id?.toString(),
      marketplace: 'N11',
      date: new Date(o.createDate).toISOString().split('T')[0],
      product: o.orderItemList?.orderItem?.[0]?.productSellerCode || 'Ürün',
      quantity: o.orderItemList?.orderItem?.reduce((s, i) => s + i.quantity, 0) || 1,
      amount: parseFloat(o.totalAmount),
      status: mapN11Status(o.status),
    }));

    if (orders.length > 0) await saveToFirestore(req.user.uid, 'orders', orders);

    res.json({ success: true, count: orders.length, orders });
  } catch (err) {
    console.error('N11 orders error:', err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

function mapN11Status(s) {
  const map = { New: 'Beklemede', Approved: 'Hazırlanıyor', Shipped: 'Kargoda', Completed: 'Teslim Edildi', Cancelled: 'İptal' };
  return map[s] || s;
}

// ── AMAZON SP-API ─────────────────────────────────────────────────────────────
let amazonAccessToken = null;
let amazonTokenExpiry = 0;

async function getAmazonToken() {
  if (amazonAccessToken && Date.now() < amazonTokenExpiry - 60_000) return amazonAccessToken;
  const { data } = await axios.post('https://api.amazon.com/auth/o2/token', {
    grant_type: 'refresh_token',
    refresh_token: process.env.AMAZON_REFRESH_TOKEN,
    client_id: process.env.AMAZON_CLIENT_ID,
    client_secret: process.env.AMAZON_CLIENT_SECRET,
  });
  amazonAccessToken = data.access_token;
  amazonTokenExpiry = Date.now() + data.expires_in * 1000;
  return amazonAccessToken;
}

app.get('/api/amazon/orders', verifyFirebaseToken, async (req, res) => {
  try {
    const token = await getAmazonToken();
    const createdAfter = req.query.startDate || new Date(Date.now() - 7 * 86400_000).toISOString();

    const { data } = await axios.get('https://sellingpartnerapi-eu.amazon.com/orders/v0/orders', {
      headers: { 'x-amz-access-token': token, Accept: 'application/json' },
      params: {
        MarketplaceIds: process.env.AMAZON_MARKETPLACE_ID,
        CreatedAfter: createdAfter,
        OrderStatuses: 'Unshipped,PartiallyShipped,Shipped',
      },
    });

    const orders = (data.payload?.Orders || []).map(o => ({
      id: `amazon_${o.AmazonOrderId}`,
      orderNo: o.AmazonOrderId,
      marketplace: 'Amazon',
      date: new Date(o.PurchaseDate).toISOString().split('T')[0],
      product: 'Amazon Siparişi',
      quantity: parseInt(o.NumberOfItemsShipped || o.NumberOfItemsUnshipped || 1),
      amount: parseFloat(o.OrderTotal?.Amount || 0),
      status: mapAmazonStatus(o.OrderStatus),
    }));

    if (orders.length > 0) await saveToFirestore(req.user.uid, 'orders', orders);

    res.json({ success: true, count: orders.length, orders });
  } catch (err) {
    console.error('Amazon orders error:', err.response?.data || err.message);
    res.status(err.response?.status || 500).json({ error: err.response?.data?.message || err.message });
  }
});

function mapAmazonStatus(s) {
  const map = { Pending: 'Beklemede', Unshipped: 'Hazırlanıyor', PartiallyShipped: 'Kargoda', Shipped: 'Kargoda', Delivered: 'Teslim Edildi', Canceled: 'İptal' };
  return map[s] || s;
}

// ── Tüm Pazaryerlerini Senkronize Et ─────────────────────────────────────────
app.post('/api/sync/all', verifyFirebaseToken, async (req, res) => {
  const results = {};
  const errors = {};

  const jobs = [
    { key: 'trendyol_orders', url: '/api/trendyol/orders' },
    { key: 'trendyol_products', url: '/api/trendyol/products' },
    { key: 'hepsiburada_orders', url: '/api/hepsiburada/orders' },
    { key: 'hepsiburada_products', url: '/api/hepsiburada/products' },
    { key: 'n11_orders', url: '/api/n11/orders' },
    { key: 'amazon_orders', url: '/api/amazon/orders' },
  ];

  // Her birini iç route'a yönlendir
  for (const job of jobs) {
    try {
      const fakeReq = { query: {}, user: req.user };
      const handler = app._router.stack.find(r => r.route?.path === job.url)?.route?.stack?.[1]?.handle;
      if (handler) {
        await new Promise((resolve) => {
          const fakeRes = {
            json: (d) => { results[job.key] = d; resolve(); },
            status: () => ({ json: (e) => { errors[job.key] = e; resolve(); } }),
          };
          handler(fakeReq, fakeRes);
        });
      }
    } catch (e) {
      errors[job.key] = e.message;
    }
  }

  // Son sync zamanını Firestore'a yaz
  await db.doc(`users/${req.user.uid}/settings/lastSync`).set({ syncedAt: admin.firestore.FieldValue.serverTimestamp() });

  res.json({ success: true, results, errors });
});

// ── Health Check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), version: '1.0.0' });
});

app.listen(PORT, () => console.log(`🚀 Pazaryeri Proxy Sunucusu çalışıyor: http://localhost:${PORT}`));
