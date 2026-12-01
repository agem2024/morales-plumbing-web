// ================================================================
// MORALES PLUMBING — Firebase Cloud Functions (Security Layer P0)
// Proxies seguros para Telegram Dispatch, Karla IA y Google TTS.
// CERO credenciales en frontend. Configurar secretos via:
//   firebase functions:secrets:set TELEGRAM_BOT_TOKEN
//   firebase functions:secrets:set TELEGRAM_CHAT_ID
//   firebase functions:secrets:set GEMINI_API_KEY
//   firebase functions:secrets:set GOOGLE_TTS_API_KEY
// ================================================================

const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const cors = require('cors');

if (!admin.apps.length) {
    admin.initializeApp();
}

const TELEGRAM_BOT_TOKEN = defineSecret('TELEGRAM_BOT_TOKEN');
const TELEGRAM_CHAT_ID   = defineSecret('TELEGRAM_CHAT_ID');
const GEMINI_API_KEY     = defineSecret('GEMINI_API_KEY');
const GOOGLE_TTS_API_KEY = defineSecret('GOOGLE_TTS_API_KEY');

const ALLOWED_ORIGINS = [
    'https://morales-plumbing.com',
    'https://www.morales-plumbing.com',
    'https://morales-plumbing-web.web.app',
    'https://morales-plumbing-web.firebaseapp.com',
    'http://localhost:5000',
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    'http://localhost:8080',
    'http://127.0.0.1:8091'
];

const ALLOWED_GEMINI_MODELS = new Set(['gemini-2.5-flash', 'gemini-2.0-flash']);

// Per-IP in-memory sliding window rate limiter
const _rateMap = new Map();
function isRateLimited(req, bucket, maxReq, windowMs) {
    const ip = (req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
    const key = bucket + ':' + ip;
    const now = Date.now();
    const hits = (_rateMap.get(key) || []).filter(ts => now - ts < windowMs);
    if (hits.length >= maxReq) return true;
    hits.push(now);
    _rateMap.set(key, hits);
    return false;
}

const corsHandler = cors({
    origin: (origin, callback) => {
        if (origin && ALLOWED_ORIGINS.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Origin not allowed by Morales Plumbing CORS policy'));
        }
    },
    methods: ['POST', 'OPTIONS']
});

function sanitizeText(str, maxLen = 2500) {
    return String(str || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, maxLen);
}

// ----------------------------------------------------------------
// 1. DISPATCH TELEGRAM NOTIFICATION (Reemplaza token expuesto en JS)
// ----------------------------------------------------------------
exports.dispatchTelegramNotification = onRequest(
    {
        region: 'us-central1',
        secrets: [TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID],
        maxInstances: 10
    },
    (req, res) => {
        corsHandler(req, res, async () => {
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method Not Allowed' });
            }
            if (isRateLimited(req, 'tg', 6, 60000)) {
                return res.status(429).json({ error: 'Too many requests. Please try again later.' });
            }

            try {
                const { text, eventType } = req.body || {};
                const cleanText = sanitizeText(text, 3500);
                if (!cleanText) {
                    return res.status(400).json({ error: 'Missing notification text' });
                }

                const botToken = TELEGRAM_BOT_TOKEN.value();
                const chatId   = TELEGRAM_CHAT_ID.value();
                if (!botToken || !chatId) {
                    return res.status(503).json({ error: 'Telegram dispatch not configured on server' });
                }

                const tgResp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: chatId,
                        text: cleanText,
                        parse_mode: 'Markdown'
                    })
                });

                const tgData = await tgResp.json();
                if (!tgResp.ok || !tgData.ok) {
                    console.error('[dispatchTelegramNotification] Telegram API error:', tgData);
                    return res.status(502).json({ error: 'Telegram gateway rejected message' });
                }

                return res.status(200).json({
                    success: true,
                    eventType: sanitizeText(eventType || 'notification', 64)
                });
            } catch (err) {
                console.error('[dispatchTelegramNotification] Error:', err.message);
                return res.status(500).json({ error: 'Internal dispatch error' });
            }
        });
    }
);

// ----------------------------------------------------------------
// 2. KARLA IA CHAT PROXY (Elimina GEMINI_KEYS del cliente)
// ----------------------------------------------------------------
exports.karlaChatProxy = onRequest(
    {
        region: 'us-central1',
        secrets: [GEMINI_API_KEY],
        maxInstances: 10
    },
    (req, res) => {
        corsHandler(req, res, async () => {
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method Not Allowed' });
            }
            if (isRateLimited(req, 'tg', 6, 60000)) {
                return res.status(429).json({ error: 'Too many requests. Please try again later.' });
            }

            try {
                const { messages, systemPrompt, model } = req.body || {};
                if (!Array.isArray(messages) || messages.length === 0) {
                    return res.status(400).json({ error: 'Messages array is required' });
                }

                const apiKey = GEMINI_API_KEY.value();
                if (!apiKey) {
                    return res.status(503).json({ error: 'GEMINI_API_KEY not configured' });
                }

                const requestedModel = sanitizeText(model || 'gemini-2.5-flash', 64);
                const targetModel = ALLOWED_GEMINI_MODELS.has(requestedModel) ? requestedModel : 'gemini-2.5-flash';
                const contents = messages.slice(-16).map(m => ({
                    role: m.role === 'user' ? 'user' : 'model',
                    parts: [{ text: sanitizeText(m.content, 2000) }]
                }));

                const payload = {
                    contents,
                    generationConfig: {
                        temperature: 0.7,
                        maxOutputTokens: 512
                    }
                };
                if (systemPrompt) {
                    payload.system_instruction = {
                        parts: [{ text: sanitizeText(systemPrompt, 12000) }]
                    };
                }

                const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${apiKey}`;
                const resp = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });

                const data = await resp.json();
                if (!resp.ok) {
                    console.error('[karlaChatProxy] Gemini error:', data.error?.message || resp.status);
                    return res.status(resp.status).json({ error: data.error?.message || 'Upstream AI error' });
                }

                const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
                return res.status(200).json({ reply });
            } catch (err) {
                console.error('[karlaChatProxy] Error:', err.message);
                return res.status(500).json({ error: 'Internal AI proxy error' });
            }
        });
    }
);

// ----------------------------------------------------------------
// 3. KARLA NEURAL TTS PROXY (Elimina clave cliente y HTTP 400)
// ----------------------------------------------------------------
exports.karlaTtsProxy = onRequest(
    {
        region: 'us-central1',
        secrets: [GOOGLE_TTS_API_KEY],
        maxInstances: 10
    },
    (req, res) => {
        corsHandler(req, res, async () => {
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method Not Allowed' });
            }
            if (isRateLimited(req, 'tg', 6, 60000)) {
                return res.status(429).json({ error: 'Too many requests. Please try again later.' });
            }

            try {
                const { text, lang } = req.body || {};
                const cleanText = sanitizeText(text, 800);
                if (!cleanText) {
                    return res.status(400).json({ error: 'Text is required' });
                }

                const apiKey = GOOGLE_TTS_API_KEY.value();
                if (!apiKey) {
                    return res.status(503).json({ error: 'GOOGLE_TTS_API_KEY not configured' });
                }

                const voiceMap = {
                    es: { languageCode: 'es-US', name: 'es-US-Neural2-A', ssmlGender: 'FEMALE' },
                    en: { languageCode: 'en-US', name: 'en-US-Neural2-F', ssmlGender: 'FEMALE' },
                    zh: { languageCode: 'cmn-CN', name: 'cmn-CN-Wavenet-A', ssmlGender: 'FEMALE' },
                    vi: { languageCode: 'vi-VN', name: 'vi-VN-Wavenet-A', ssmlGender: 'FEMALE' },
                    tl: { languageCode: 'fil-PH', name: 'fil-PH-Wavenet-A', ssmlGender: 'FEMALE' },
                    hi: { languageCode: 'hi-IN', name: 'hi-IN-Wavenet-A', ssmlGender: 'FEMALE' }
                };
                const voice = voiceMap[lang] || voiceMap.es;

                const resp = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        input: { text: cleanText },
                        voice,
                        audioConfig: {
                            audioEncoding: 'MP3',
                            speakingRate: 0.96,
                            pitch: 0.0
                        }
                    })
                });

                const data = await resp.json();
                if (!resp.ok || !data.audioContent) {
                    return res.status(resp.status || 502).json({ error: data.error?.message || 'TTS synthesis failed' });
                }

                return res.status(200).json({ audioContent: data.audioContent });
            } catch (err) {
                console.error('[karlaTtsProxy] Error:', err.message);
                return res.status(500).json({ error: 'Internal TTS proxy error' });
            }
        });
    }
);

// ----------------------------------------------------------------
// 4. STRIPE CHECKOUT SESSION (Membresias Standard/Premium + Pagos)
// ----------------------------------------------------------------
const STRIPE_SECRET_KEY     = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');

exports.createCheckoutSession = onRequest(
    {
        region: 'us-central1',
        secrets: [STRIPE_SECRET_KEY],
        maxInstances: 10
    },
    (req, res) => {
        corsHandler(req, res, async () => {
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method Not Allowed' });
            }
            if (isRateLimited(req, 'tg', 6, 60000)) {
                return res.status(429).json({ error: 'Too many requests. Please try again later.' });
            }

            try {
                const body = req.body || {};
                const stripeKey = STRIPE_SECRET_KEY.value();
                if (!stripeKey) {
                    return res.status(503).json({
                        success: false,
                        message: 'Stripe pendiente de activacion en servidor. Puedes pagar via Zelle a moralesplumbing026@gmail.com | (669) 213-4422.'
                    });
                }

                const stripe = require('stripe')(stripeKey);
                const uid = sanitizeText(body.uid || '', 128);
                let sessionParams = {};

                if (body.type === 'subscription') {
                    const tier = body.tier === 'premium' ? 'premium' : 'standard';
                    const unitAmount = tier === 'premium' ? 4999 : 1999;
                    const planName = tier === 'premium'
                        ? 'Morales Plumbing - Membresia Premium'
                        : 'Morales Plumbing - Membresia Standard';

                    sessionParams = {
                        payment_method_types: ['card'],
                        mode: 'subscription',
                        customer_email: sanitizeText(body.customerEmail || '', 160) || undefined,
                        client_reference_id: uid || undefined,
                        line_items: [{
                            price_data: {
                                currency: 'usd',
                                product_data: {
                                    name: planName,
                                    description: tier === 'premium'
                                        ? '20% de descuento en servicios + 2 inspecciones preventivas anuales.'
                                        : '10% de descuento en servicios + 1 inspeccion preventiva anual.'
                                },
                                unit_amount: unitAmount,
                                recurring: { interval: 'month' }
                            },
                            quantity: 1
                        }],
                        success_url: sanitizeText(body.successUrl || 'https://morales-plumbing.com/?payment_success=true&tier=' + tier, 300),
                        cancel_url: sanitizeText(body.cancelUrl || 'https://morales-plumbing.com/?payment_cancelled=true', 300),
                        metadata: {
                            uid,
                            tier,
                            customerName: sanitizeText(body.customerName || '', 120)
                        },
                        subscription_data: {
                            metadata: { uid, tier }
                        }
                    };
                } else {
                    const amountDollars = Math.max(1, Math.min(50000, parseFloat(body.amount) || 50));
                    sessionParams = {
                        payment_method_types: ['card'],
                        mode: 'payment',
                        customer_email: sanitizeText(body.customerEmail || '', 160) || undefined,
                        client_reference_id: uid || undefined,
                        line_items: [{
                            price_data: {
                                currency: 'usd',
                                product_data: {
                                    name: sanitizeText(body.description || 'Servicio de Plomeria Profesional - Morales Plumbing', 160)
                                },
                                unit_amount: Math.round(amountDollars * 100)
                            },
                            quantity: 1
                        }],
                        success_url: sanitizeText(body.successUrl || 'https://morales-plumbing.com/?service_payment_success=true', 300),
                        cancel_url: sanitizeText(body.cancelUrl || 'https://morales-plumbing.com/?payment_cancelled=true', 300),
                        metadata: {
                            uid,
                            type: 'custom_payment'
                        }
                    };
                }

                const session = await stripe.checkout.sessions.create(sessionParams);
                return res.status(200).json({
                    success: true,
                    sessionId: session.id,
                    url: session.url
                });
            } catch (err) {
                console.error('[createCheckoutSession] Error:', err.message);
                return res.status(500).json({ error: err.message });
            }
        });
    }
);

// ----------------------------------------------------------------
// 5. STRIPE WEBHOOK (Actualizacion verificada de membresias en Firestore)
// ----------------------------------------------------------------
exports.stripeWebhook = onRequest(
    {
        region: 'us-central1',
        secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET],
        maxInstances: 10
    },
    async (req, res) => {
        if (req.method !== 'POST') {
            return res.status(405).send('Method Not Allowed');
        }

        try {
            const stripe = require('stripe')(STRIPE_SECRET_KEY.value());
            const sig = req.headers['stripe-signature'];
            const event = stripe.webhooks.constructEvent(req.rawBody, sig, STRIPE_WEBHOOK_SECRET.value());
            const db = admin.firestore();

            if (event.type === 'checkout.session.completed') {
                const session = event.data.object;
                const uid = session.metadata?.uid || session.client_reference_id;
                const tier = session.metadata?.tier;
                if (uid && (tier === 'standard' || tier === 'premium')) {
                    await db.collection('user_profiles').doc(uid).set({
                        membership: tier,
                        membershipVerified: true,
                        stripeCustomerId: session.customer || null,
                        stripeSubscriptionId: session.subscription || null,
                        membershipUpdatedAt: new Date().toISOString()
                    }, { merge: true });
                }
            } else if (event.type === 'customer.subscription.deleted') {
                const sub = event.data.object;
                const uid = sub.metadata?.uid;
                if (uid) {
                    await db.collection('user_profiles').doc(uid).set({
                        membership: 'free',
                        membershipVerified: false,
                        membershipUpdatedAt: new Date().toISOString()
                    }, { merge: true });
                }
            }

            return res.status(200).json({ received: true });
        } catch (err) {
            console.error('[stripeWebhook] Signature/processing error:', err.message);
            return res.status(400).send(`Webhook Error: ${err.message}`);
        }
    }
);

// ----------------------------------------------------------------
// 6. STRIPE BILLING PORTAL (Cancelacion 1-clic California ARL BPC 17600)
// ----------------------------------------------------------------
exports.createBillingPortalSession = onRequest(
    {
        region: 'us-central1',
        secrets: [STRIPE_SECRET_KEY],
        maxInstances: 5
    },
    (req, res) => {
        corsHandler(req, res, async () => {
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method Not Allowed' });
            }
            if (isRateLimited(req, 'tg', 6, 60000)) {
                return res.status(429).json({ error: 'Too many requests. Please try again later.' });
            }

            try {
                const authHeader = req.headers.authorization || '';
                if (!authHeader.startsWith('Bearer ')) {
                    return res.status(401).json({ error: 'Authentication required (Bearer ID token)' });
                }
                const idToken = authHeader.slice(7).trim();
                const decoded = await admin.auth().verifyIdToken(idToken);
                const cleanUid = sanitizeText(decoded.uid || '', 128);
                const { returnUrl } = req.body || {};
                if (!cleanUid) {
                    return res.status(401).json({ error: 'Invalid authenticated UID' });
                }

                const doc = await admin.firestore().collection('user_profiles').doc(cleanUid).get();
                const customerId = doc.exists ? doc.data().stripeCustomerId : null;
                if (!customerId) {
                    return res.status(404).json({ error: 'No active Stripe subscription found for this account' });
                }

                const stripe = require('stripe')(STRIPE_SECRET_KEY.value());
                const portal = await stripe.billingPortal.sessions.create({
                    customer: customerId,
                    return_url: sanitizeText(returnUrl || 'https://morales-plumbing.com/', 300)
                });
                return res.status(200).json({ url: portal.url });
            } catch (err) {
                console.error('[createBillingPortalSession] Error:', err.message);
                return res.status(500).json({ error: err.message });
            }
        });
    }
);
