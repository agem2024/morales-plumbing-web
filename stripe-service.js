// ============================================================
// MORALES PLUMBING — Stripe Payment & Membership Service v2.0
// Routed via Firebase Cloud Functions (compatible with GitHub Pages)
// CCPA, PCI-DSS & California ARL (BPC 17600) Compliant
// ============================================================

const STRIPE_PUBLIC_KEY = window.STRIPE_PUBLISHABLE_KEY || '';
let _stripeInstance = null;

function getFunctionsBaseUrl() {
    return window.MORALES_FUNCTIONS_BASE_URL || 'https://orion-cloud-1.onrender.com';
}

async function getStripe() {
    if (_stripeInstance) return _stripeInstance;
    if (!STRIPE_PUBLIC_KEY) return null;
    if (typeof Stripe !== 'undefined') {
        _stripeInstance = Stripe(STRIPE_PUBLIC_KEY);
        return _stripeInstance;
    }
    return new Promise((resolve) => {
        const script = document.createElement('script');
        script.src = 'https://js.stripe.com/v3/';
        script.onload = () => {
            if (typeof Stripe !== 'undefined') {
                _stripeInstance = Stripe(STRIPE_PUBLIC_KEY);
                resolve(_stripeInstance);
            } else {
                resolve(null);
            }
        };
        script.onerror = () => resolve(null);
        document.head.appendChild(script);
    });
}

async function checkoutMembership(tier) {
    const profile = JSON.parse(localStorage.getItem('morales_client_profile') || '{}');
    const email = profile.email || '';
    const name = profile.name || '';
    const uid = (window.MoralesFirebase && typeof window.MoralesFirebase.getCurrentUserId === 'function')
        ? window.MoralesFirebase.getCurrentUserId()
        : '';

    const btn = document.getElementById(`stripe-pay-btn-${tier}`) || document.getElementById(`upgrade-btn-${tier}`);
    try {
        if (btn) {
            btn.disabled = true;
            btn.dataset.originalText = btn.innerHTML;
            btn.innerHTML = '<span>Conectando con Stripe...</span>';
        }

        const response = await fetch(`${getFunctionsBaseUrl()}/createCheckoutSession`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'subscription',
                tier,
                uid,
                customerEmail: email,
                customerName: name,
                successUrl: window.location.origin + '/?payment_success=true&tier=' + encodeURIComponent(tier),
                cancelUrl: window.location.origin + '/?payment_cancelled=true'
            })
        });

        const data = await response.json();

        if (data.url) {
            window.location.href = data.url;
        } else if (data.sessionId) {
            const stripe = await getStripe();
            if (stripe) {
                await stripe.redirectToCheckout({ sessionId: data.sessionId });
            } else {
                throw new Error('No se pudo inicializar la pasarela de Stripe');
            }
        } else {
            alert(data.message || 'Opciones de pago disponibles: tarjeta via Stripe o Zelle a moralesplumbing026@gmail.com | (669) 213-4422.');
        }
    } catch (err) {
        console.error('[Stripe Checkout Error]', err);
        alert('No se pudo conectar con Stripe en este momento. Puedes pagar directamente via Zelle a moralesplumbing026@gmail.com | (669) 213-4422.');
    } finally {
        if (btn && btn.dataset.originalText) {
            btn.innerHTML = btn.dataset.originalText;
            btn.disabled = false;
        }
    }
}

async function checkoutCustomService(amountInDollars, description) {
    const profile = JSON.parse(localStorage.getItem('morales_client_profile') || '{}');
    const uid = (window.MoralesFirebase && typeof window.MoralesFirebase.getCurrentUserId === 'function')
        ? window.MoralesFirebase.getCurrentUserId()
        : '';

    try {
        const response = await fetch(`${getFunctionsBaseUrl()}/createCheckoutSession`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'custom_payment',
                amount: amountInDollars,
                description: description || 'Servicio de Plomeria Profesional Morales Plumbing',
                uid,
                customerEmail: profile.email || '',
                customerName: profile.name || '',
                successUrl: window.location.origin + '/?service_payment_success=true',
                cancelUrl: window.location.origin + '/?payment_cancelled=true'
            })
        });
        const data = await response.json();
        if (data.url) {
            window.location.href = data.url;
        } else {
            alert(data.message || 'Opciones de pago procesadas.');
        }
    } catch (e) {
        console.error('[Custom Payment Error]', e);
        alert('Error iniciando el pago. Contacta a Morales Plumbing al (669) 213-4422.');
    }
}

async function openBillingPortal() {
    const uid = (window.MoralesFirebase && typeof window.MoralesFirebase.getCurrentUserId === 'function')
        ? window.MoralesFirebase.getCurrentUserId()
        : '';
    if (!uid) {
        alert('Inicia sesion en Mi Cuenta para administrar o cancelar tu suscripcion.');
        return;
    }

    try {
        const headers = { 'Content-Type': 'application/json' };
        if (window.MoralesFirebase && typeof window.MoralesFirebase.getCurrentUser === 'function') {
            const user = window.MoralesFirebase.getCurrentUser();
            if (user && typeof user.getIdToken === 'function') {
                const idToken = await user.getIdToken();
                if (idToken) headers['Authorization'] = `Bearer ${idToken}`;
            }
        }
        const resp = await fetch(`${getFunctionsBaseUrl()}/createBillingPortalSession`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                uid,
                returnUrl: window.location.origin + '/'
            })
        });
        const data = await resp.json();
        if (resp.ok && data.url) {
            window.location.href = data.url;
        } else {
            alert(data.error || 'No se encontro una suscripcion Stripe activa para esta cuenta. Tambien puedes cancelar por correo a moralesplumbing026@gmail.com.');
        }
    } catch (e) {
        console.error('[Stripe Billing Portal Error]', e);
        alert('No se pudo abrir el portal de suscripciones. Escribenos a moralesplumbing026@gmail.com o llama al (669) 213-4422.');
    }
}

window.MoralesStripe = {
    getStripe,
    checkoutMembership,
    checkoutCustomService,
    openBillingPortal
};
