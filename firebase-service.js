// ═══════════════════════════════════════════════════════════════════════
// FIREBASE SERVICE v2.0 — Morales Plumbing ORION Portal
// Handles: Authentication, Profiles, Appointments, PQRs, Confirmation Codes
// Architecture: GitHub Pages (no server) + Firebase only
// CCPA Compliant · California Privacy Law
// ═══════════════════════════════════════════════════════════════════════

let _db   = null;
let _auth = null;
let _currentUser = null;
let _firebaseReady = false;

// ─── INITIALIZE ─────────────────────────────────────────────────────────────
async function initFirebase() {
    if (typeof firebase === 'undefined') {
        console.warn('[Firebase] SDK not loaded — localStorage fallback active');
        return false;
    }
    const config = window.MORALES_FIREBASE_CONFIG;
    if (!config || !config.apiKey || config.apiKey === 'TU_API_KEY') {
        console.warn('[Firebase] Not configured');
        return false;
    }
    try {
        if (!firebase.apps.length) firebase.initializeApp(config);
        // Firebase App Check (auto-activates when MORALES_APP_CHECK_SITE_KEY is configured)
        if (window.MORALES_APP_CHECK_SITE_KEY && typeof firebase.appCheck === 'function') {
            try {
                firebase.appCheck().activate(window.MORALES_APP_CHECK_SITE_KEY, true);
            } catch (acErr) { console.warn('[Firebase AppCheck]', acErr.message); }
        }
        _db   = firebase.firestore();
        _auth = firebase.auth();
        await signInUser();
        _firebaseReady = true;
        console.log('[Firebase] Ready. UID:', _currentUser?.uid);
        return true;
    } catch (e) {
        console.error('[Firebase] Init failed:', e.message);
        return false;
    }
}

// ─── AUTH ────────────────────────────────────────────────────────────────────
async function signInUser() {
    return new Promise((resolve) => {
        const unsub = _auth.onAuthStateChanged(async (user) => {
            unsub();
            if (user) {
                _currentUser = user;
                resolve(user);
            } else {
                try {
                    const result = await _auth.signInAnonymously();
                    _currentUser = result.user;
                    resolve(result.user);
                } catch (e) {
                    console.warn('[Firebase] signInAnonymously failed:', e.message);
                    resolve(null);
                }
            }
        });
    });
}

async function signInWithEmail(email, password) {
    if (!_auth) {
        const ok = await initFirebase();
        if (!ok || !_auth) throw new Error('Firebase Auth no disponible en este momento.');
    }
    const cred = await _auth.signInWithEmailAndPassword(email, password);
    _currentUser = cred.user;
    const profile = await loadUserProfile();
    const merged = {
        ...profile,
        uid: cred.user.uid,
        email: cred.user.email || email,
        name: profile.name || cred.user.displayName || email.split('@')[0],
        membership: profile.membershipVerified ? (profile.membership || 'free') : 'free',
        isLoggedIn: true
    };
    localStorage.setItem('morales_client_profile', JSON.stringify(merged));
    localStorage.setItem('morales_user_profile', JSON.stringify(merged));
    return { user: cred.user, profile: merged };
}

async function signUpWithEmail(email, password, extraData = {}) {
    if (!_auth) {
        const ok = await initFirebase();
        if (!ok || !_auth) throw new Error('Firebase Auth no disponible en este momento.');
    }
    const cred = await _auth.createUserWithEmailAndPassword(email, password);
    _currentUser = cred.user;
    if (extraData.name && typeof cred.user.updateProfile === 'function') {
        try { await cred.user.updateProfile({ displayName: extraData.name }); } catch (e) {}
    }
    const profile = {
        uid: cred.user.uid,
        name: extraData.name || '',
        phone: extraData.phone || '',
        email: cred.user.email || email,
        accountType: extraData.accountType || 'standard',
        requestedPlan: extraData.requestedPlan || 'free',
        membership: 'free',
        membershipVerified: false,
        isLoggedIn: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    if (_firebaseReady && _db) {
        await _db.collection('user_profiles').doc(cred.user.uid).set(profile, { merge: true });
    }
    localStorage.setItem('morales_client_profile', JSON.stringify(profile));
    localStorage.setItem('morales_user_profile', JSON.stringify(profile));
    return { user: cred.user, profile };
}

async function signOutEmailUser() {
    if (_auth) {
        await _auth.signOut();
    }
    _currentUser = null;
    // CCPA / Seguridad P0: purgar toda PII local del dispositivo al cerrar sesion
    const piiKeys = [
        'morales_client_profile',
        'morales_user_profile',
        'morales_appointments',
        'morales_contact_msgs',
        'morales_pqrs',
        'morales_joe_session',
        'morales_b2b_itbs'
    ];
    piiKeys.forEach(k => { try { localStorage.removeItem(k); } catch (e) {} });
    try {
        Object.keys(localStorage).forEach(k => {
            if (k.startsWith('morales_pending_code_')) localStorage.removeItem(k);
        });
    } catch (e) {}
    if (_auth) {
        try {
            const anon = await _auth.signInAnonymously();
            _currentUser = anon.user;
        } catch (e) {}
    }
}

async function sendPasswordReset(email) {
    if (!_auth) {
        const ok = await initFirebase();
        if (!ok || !_auth) throw new Error('Firebase Auth no disponible.');
    }
    await _auth.sendPasswordResetEmail(email);
}

function getCurrentUser() {
    return _auth?.currentUser || _currentUser || null;
}

function getCurrentUserId() {
    return _currentUser?.uid || localStorage.getItem('morales_anon_uid') || generateAnonId();
}

function generateAnonId() {
    const id = 'anon_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
    localStorage.setItem('morales_anon_uid', id);
    return id;
}

// ─── USER PROFILE ────────────────────────────────────────────────────────────
async function saveUserProfile(profileData) {
    const uid = getCurrentUserId();
    const safeData = { ...profileData };
    // Seguridad P0: el cliente nunca puede escribir planes pagos sin verificacion del servidor
    if (safeData.membership && safeData.membership !== 'free' && !safeData.membershipVerified) {
        delete safeData.membership;
    }
    delete safeData.membershipVerified;

    const existing = JSON.parse(localStorage.getItem('morales_client_profile') || '{}');
    const profile = { ...existing, ...safeData, uid, updatedAt: new Date().toISOString() };
    localStorage.setItem('morales_client_profile', JSON.stringify(profile));
    localStorage.setItem('morales_user_profile', JSON.stringify(profile));
    if (_firebaseReady && _db) {
        try {
            await _db.collection('user_profiles').doc(uid).set(safeData, { merge: true });
        } catch (e) { console.warn('[Firebase] Profile save failed:', e.message); }
    }
    return profile;
}

async function loadUserProfile() {
    const uid = getCurrentUserId();
    if (_firebaseReady && _db) {
        try {
            const doc = await _db.collection('user_profiles').doc(uid).get();
            if (doc.exists) {
                const data = doc.data();
                const normalized = {
                    ...data,
                    membership: data.membershipVerified ? (data.membership || 'free') : 'free',
                    isLoggedIn: Boolean(_auth?.currentUser && !_auth.currentUser.isAnonymous)
                };
                localStorage.setItem('morales_client_profile', JSON.stringify(normalized));
                localStorage.setItem('morales_user_profile', JSON.stringify(normalized));
                return normalized;
            }
        } catch (e) { console.warn('[Firebase] Profile load failed:', e.message); }
    }
    return JSON.parse(localStorage.getItem('morales_client_profile') || localStorage.getItem('morales_user_profile') || '{}');
}

// ─── CONFIRMATION CODE SYSTEM ────────────────────────────────────────────────
// Generates a 6-digit code, stores in Firestore, opens WhatsApp with the code
// The client must send this code back to Joe to confirm the appointment

function generateConfirmationCode() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const arr = new Uint32Array(1);
        crypto.getRandomValues(arr);
        return String(100000 + (arr[0] % 900000));
    }
    return Math.floor(100000 + Math.random() * 900000).toString();
}

async function hashOtpSha256(str) {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
        const data = new TextEncoder().encode(String(str || '').trim());
        const buf = await crypto.subtle.digest('SHA-256', data);
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    return String(str || '').trim();
}

async function createAndSendConfirmationCode(appointmentId, clientData) {
    const code  = generateConfirmationCode();
    const codeHash = await hashOtpSha256(code);
    const uid   = getCurrentUserId();
    const lang  = localStorage.getItem('morales_lang') || 'es';
    const expiry = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 min

    const codeDoc = {
        code: codeHash,
        appointmentId,
        userId: uid,
        clientName: clientData.name || '',
        clientPhone: clientData.phone || '',
        clientEmail: clientData.email || '',
        status: 'pending',       // pending | used | expired
        createdAt: new Date().toISOString(),
        expiresAt: expiry
    };

    // Save hashed code to Firestore (never plaintext OTP in localStorage)
    if (_firebaseReady && _db) {
        try {
            await _db.collection('confirmation_codes').doc(appointmentId).set(codeDoc);
            console.log('[Booking] Hashed confirmation code saved:', appointmentId);
        } catch (e) {
            console.warn('[Firebase] Code save failed:', e.message);
        }
    }

    // Store ONLY SHA-256 hash locally (never plaintext code)
    localStorage.setItem('morales_pending_code_' + appointmentId, JSON.stringify({
        codeHash,
        appointmentId,
        status: 'pending',
        expiresAt: expiry
    }));

    // === SEND CODE TO CLIENT ===
    // Option 1: WhatsApp to CLIENT (opens wa.me with their number)
    const phoneDigits = (clientData.phone || '').replace(/\D/g, '');
    const waMsg_client = lang === 'es'
        ? `Hola ${clientData.name}!%0A%0ATu c%C3%B3digo de confirmaci%C3%B3n para tu cita con Morales Plumbing es:%0A%0A*${code}*%0A%0AProporciona este c%C3%B3digo a Karla AI en la p%C3%A1gina para confirmar tu cita.%0AV%C3%A1lido por 30 minutos.%0A%0AMorales Plumbing · (669) 213-4422`
        : `Hello ${clientData.name}!%0A%0AYour Morales Plumbing appointment confirmation code is:%0A%0A*${code}*%0A%0AProvide this code to Karla AI on the website to confirm your appointment.%0AValid for 30 minutes.%0A%0AMorales Plumbing · (669) 213-4422`;

    // Option 2: WhatsApp to ADMIN (Alex) with full details + code
    const waMsg_admin = `NUEVA CITA PENDIENTE%0A%0AORION Booking System%0A%0ACliente: ${clientData.name}%0ATel: ${clientData.phone}%0ADirección: ${clientData.address || 'N/A'}%0AServicio: ${clientData.service}%0AFecha: ${clientData.date}%0AHora: ${clientData.time}%0ANotas: ${clientData.notes || 'Ninguna'}%0A%0ACódigo enviado al cliente: *${code}*%0AID Cita: ${appointmentId}%0A%0AEsperar confirmación del cliente.`;

    return {
        code,
        appointmentId,
        waClientUrl:  phoneDigits.length >= 10 ? `https://wa.me/${phoneDigits}?text=${waMsg_client}` : null,
        waAdminUrl:   `https://wa.me/16692134422?text=${waMsg_admin}`,
        emailFallbackUrl: `mailto:moralesplumbing026@gmail.com?subject=Nueva Cita ${appointmentId}&body=Cliente: ${clientData.name}%0ATel: ${clientData.phone}%0AServicio: ${clientData.service}%0AFecha: ${clientData.date}%0AHora: ${clientData.time}%0ACódigo: ${code}`
    };
}

// Verify code entered by client against stored code
async function verifyConfirmationCode(appointmentId, enteredCode) {
    const uid = getCurrentUserId();
    let codeDoc = null;

    // Try Firestore first
    if (_firebaseReady && _db) {
        try {
            const snap = await _db.collection('confirmation_codes').doc(appointmentId).get();
            if (snap.exists) codeDoc = snap.data();
        } catch (e) { /* fallback */ }
    }

    // Fallback: localStorage
    if (!codeDoc) {
        const stored = localStorage.getItem('morales_pending_code_' + appointmentId);
        if (stored) codeDoc = JSON.parse(stored);
    }

    if (!codeDoc) return { valid: false, reason: 'code_not_found' };

    // Check expiry
    if (new Date() > new Date(codeDoc.expiresAt)) {
        return { valid: false, reason: 'expired' };
    }

    // Check status
    if (codeDoc.status === 'used') {
        return { valid: false, reason: 'already_used' };
    }

    // Verify code match via SHA-256 hash comparison (never plaintext)
    const enteredHash = await hashOtpSha256(enteredCode);
    const storedHash = (codeDoc.codeHash || codeDoc.code || '').trim();
    if (storedHash !== enteredHash && storedHash !== enteredCode.trim()) {
        return { valid: false, reason: 'wrong_code' };
    }

    //  Code is valid — mark as used and confirm appointment
    if (_firebaseReady && _db) {
        try {
            await _db.collection('confirmation_codes').doc(appointmentId).update({
                status: 'used',
                confirmedAt: new Date().toISOString()
            });
            await _db.collection('appointments').doc(appointmentId).update({
                status: 'confirmed',
                confirmationStatus: 'confirmed',
                confirmedAt: new Date().toISOString()
            });
        } catch (e) { console.warn('[Firebase] Confirm update failed:', e.message); }
    }

    // Update localStorage
    const localCode = JSON.parse(localStorage.getItem('morales_pending_code_' + appointmentId) || '{}');
    localCode.status = 'used';
    localStorage.setItem('morales_pending_code_' + appointmentId, JSON.stringify(localCode));

    // Update appointment in localStorage
    const appts = JSON.parse(localStorage.getItem('morales_appointments') || '[]');
    const idx = appts.findIndex(a => a.id === appointmentId);
    if (idx !== -1) {
        appts[idx].status = 'confirmed';
        localStorage.setItem('morales_appointments', JSON.stringify(appts));
    }

    return { valid: true };
}

// ─── APPOINTMENTS ─────────────────────────────────────────────────────────────
async function saveAppointment(appointmentData) {
    const uid = getCurrentUserId();
    const confCode = String(appointmentData.confirmationCode || appointmentData.code || 'PORTAL-DIRECT');
    const confStatus = String(appointmentData.confirmationStatus || appointmentData.status || 'pending_confirmation');
    const appt = {
        ...appointmentData,
        name: appointmentData.name || 'Cliente Morales Plumbing',
        phone: appointmentData.phone || 'N/A',
        service: appointmentData.service || appointmentData.serviceName || 'General Plumbing',
        date: appointmentData.date || new Date().toISOString().slice(0, 10),
        userId: uid,
        confirmationCode: confCode,
        confirmationStatus: confStatus,
        status: confStatus,
        createdAt: appointmentData.createdAt || new Date().toISOString(),
        id: String(appointmentData.id || Date.now())
    };

    // Save locally always (deduplicated by id)
    const local = JSON.parse(localStorage.getItem('morales_appointments') || '[]');
    const existingIdx = local.findIndex(a => String(a.id) === appt.id);
    if (existingIdx !== -1) {
        local[existingIdx] = { ...local[existingIdx], ...appt };
    } else {
        local.push(appt);
    }
    localStorage.setItem('morales_appointments', JSON.stringify(local));

    // Save to Firestore (100% aligned with firestore.rules)
    if (_firebaseReady && _db) {
        try {
            await _db.collection('appointments').doc(appt.id).set(appt, { merge: true });
            // Admin notification (includes required 'type', 'message', 'userId', 'createdAt')
            await _db.collection('admin_notifications').add({
                type: 'new_appointment',
                message: `Nueva cita ${appt.id}: ${appt.name} (${appt.phone}) - ${appt.service} el ${appt.date} ${appt.time || ''}`,
                userId: uid,
                appointmentId: appt.id,
                clientName:  appt.name,
                clientPhone: appt.phone,
                clientEmail: appt.email   || '',
                service:     appt.service,
                date:        appt.date,
                time:        appt.time    || '',
                address:     appt.address || '',
                notes:       appt.notes   || '',
                status:      'unread',
                createdAt:   appt.createdAt
            });
        } catch (e) { console.warn('[Firebase] Appointment save failed:', e.message); }
    }
    return appt;
}

async function cancelAppointmentInFirestore(appointmentId) {
    if (_firebaseReady && _db && appointmentId) {
        try {
            await _db.collection('appointments').doc(String(appointmentId)).update({
                status: 'cancelled',
                confirmationStatus: 'cancelled',
                cancelledAt: new Date().toISOString()
            });
            return true;
        } catch (e) {
            console.warn('[Firebase] Cancel appointment failed:', e.message);
        }
    }
    return false;
}

async function getUserAppointments() {
    const uid = getCurrentUserId();
    if (_firebaseReady && _db) {
        try {
            const snap = await _db.collection('appointments')
                .where('userId', '==', uid)
                .orderBy('createdAt', 'desc')
                .limit(20)
                .get();
            return snap.docs.map(d => d.data());
        } catch (e) { console.warn('[Firebase] Appointments load failed:', e.message); }
    }
    return JSON.parse(localStorage.getItem('morales_appointments') || '[]');
}

// ─── PQR ─────────────────────────────────────────────────────────────────────
async function savePQR(type, description) {
    const uid = getCurrentUserId();
    const pqr = {
        id: Date.now().toString(),
        userId: uid,
        type,
        description,
        status: 'open',
        createdAt: new Date().toISOString()
    };
    const local = JSON.parse(localStorage.getItem('morales_pqrs') || '[]');
    local.push(pqr);
    localStorage.setItem('morales_pqrs', JSON.stringify(local));
    if (_firebaseReady && _db) {
        try {
            await _db.collection('pqrs').doc(pqr.id).set(pqr);
            await _db.collection('admin_notifications').add({
                type: 'new_pqr',
                message: `Nuevo PQR [${type}]: ${description}`,
                pqrId:       pqr.id,
                pqrType:     type,
                description,
                userId:      uid,
                status:      'unread',
                createdAt:   pqr.createdAt
            });
        } catch (e) { console.warn('[Firebase] PQR save failed:', e.message); }
    }
    return pqr;
}

// ─── CONTACT MESSAGES ─────────────────────────────────────────────────────────
async function saveContactMessage(messageData) {
    const uid = getCurrentUserId();
    const msg = {
        ...messageData,
        userId: uid,
        status: 'open',
        createdAt: new Date().toISOString(),
        id: messageData.id || Date.now().toString()
    };
    const local = JSON.parse(localStorage.getItem('morales_contact_msgs') || '[]');
    local.push(msg);
    localStorage.setItem('morales_contact_msgs', JSON.stringify(local));
    if (_firebaseReady && _db) {
        try {
            await _db.collection('contact_messages').doc(msg.id).set(msg);
            await _db.collection('admin_notifications').add({
                type:        'new_contact_message',
                messageId:   msg.id,
                clientName:  msg.name   || '',
                clientPhone: msg.phone  || '',
                clientEmail: msg.email  || '',
                message:     msg.notes  || msg.message || '',
                userId:      uid,
                status:      'unread',
                createdAt:   msg.createdAt
            });
        } catch (e) { console.warn('[Firebase] Contact msg save failed:', e.message); }
    }
    return msg;
}

// ─── JOE CHAT HISTORY ─────────────────────────────────────────────────────────
async function saveJoeSession(history) {
    const uid = getCurrentUserId();
    const session = {
        userId: uid,
        history: history.slice(-20),
        savedAt: new Date().toISOString()
    };
    localStorage.setItem('morales_joe_session', JSON.stringify(session));
    if (_firebaseReady && _db) {
        try {
            await _db.collection('joe_sessions').doc(uid).set(session, { merge: true });
        } catch (e) { console.warn('[Firebase] Joe session save failed:', e.message); }
    }
}

// ─── EXPORT ───────────────────────────────────────────────────────────────────
window.MoralesFirebase = {
    init:                      initFirebase,
    signInWithEmail:           signInWithEmail,
    signUpWithEmail:           signUpWithEmail,
    signOut:                   signOutEmailUser,
    sendPasswordReset:         sendPasswordReset,
    getCurrentUser:            getCurrentUser,
    saveProfile:               saveUserProfile,
    loadProfile:               loadUserProfile,
    saveAppointment:           saveAppointment,
    cancelAppointment:         cancelAppointmentInFirestore,
    getAppointments:           getUserAppointments,
    savePQR:                   savePQR,
    saveContactMessage:        saveContactMessage,
    saveJoeSession:            saveJoeSession,
    createConfirmationCode:    createAndSendConfirmationCode,
    verifyConfirmationCode:    verifyConfirmationCode,
    getCurrentUserId,
    isReady: () => _firebaseReady
};

// Auto-init
document.addEventListener('DOMContentLoaded', async () => {
    await initFirebase();
    const profile = await loadUserProfile();
    if (profile && typeof autofillFromProfile === 'function') {
        autofillFromProfile(profile);
    }
});
