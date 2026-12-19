import { acceptInvite, getUser, handleAuthCallback, login, logout, signup } from '@netlify/identity';

(function initFairteamsAuthCloud(global) {
  const authState = { user: null, storageUserId: null };
  const SIGNED_OUT_SCOPE = 'signed_out';
  let inviteToken = null;
  let autoSaveTimer = null;
  let isApplyingRemoteState = false;
  let isHydratingCloudState = false;
  let isSaving = false;
  let pendingSave = false;

  function readCredentials() {
    const input = document.getElementById('authEmail');
    const email = String(input?.value || '').trim().toLowerCase();
    const password = String(document.getElementById('authPassword')?.value || '');
    return { email: input?.validity.valid ? email : '', password };
  }

  function displayNameFromUser(user) {
    return user?.name || user?.email || '';
  }

  async function cloudRequest(method, state) {
    const response = await fetch('/.netlify/functions/fairteams-state', {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(method === 'PUT' ? {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state)
      } : {})
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Cloud-Zugriff fehlgeschlagen.');
    return data;
  }

  function setAuthStatus(message, isError) {
    const el = document.getElementById('authStatus');
    if (el) {
      el.textContent = message || '';
      el.style.color = isError ? 'var(--danger)' : 'var(--text-muted)';
    }
    if (typeof global.setStatus === 'function' && message) {
      global.setStatus(message, isError ? 'error' : 'info', 3200);
    }
  }

  function setSyncStatus(message, type = 'info') {
    const el = document.getElementById('syncStatus');
    if (!el) return;
    el.textContent = message || '';
    el.style.color =
      type === 'error'
        ? 'var(--danger)'
        : type === 'success'
          ? 'var(--success)'
          : 'var(--text-muted)';
  }

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function mapAuthErrorMessage(error) {
    const raw = String((error && error.message) || '').trim();
    const lower = raw.toLowerCase();

    if (!raw) return 'Unbekannter Fehler.';
    if (lower.includes('failed to fetch') || lower.includes('network')) {
      return 'Netzwerkfehler. Bitte Internetverbindung prüfen.';
    }
    if (lower.includes('email rate limit exceeded')) {
      return 'Zu viele Registrierungsversuche. Bitte kurz warten und erneut versuchen.';
    }
    if (lower.includes('invalid login credentials')) {
      return 'E-Mail-Adresse oder Passwort ist falsch.';
    }
    if (lower.includes('user already registered')) {
      return 'E-Mail-Adresse ist bereits registriert. Bitte anmelden.';
    }
    if (lower.includes('permission denied') || lower.includes('row-level security')) {
      return 'Zugriff auf den Cloud-Stand verweigert.';
    }
    return raw;
  }

  function formatLoadFailure(result) {
    if (!result) return 'Unbekannter Fehler.';
    if (result.reason === 'query_error' && result.error) {
      return mapAuthErrorMessage(result.error);
    }
    if (result.reason === 'invalid_data' && result.error) {
      return result.error.message || 'Cloud-Daten ungültig.';
    }
    if (result.reason === 'not_authenticated') {
      return 'Nicht angemeldet.';
    }
    return 'Unbekannter Fehler.';
  }

  function renderAuthTabLabel(tabLabel, loggedIn) {
    if (!tabLabel) return;
    if (loggedIn) {
      tabLabel.innerHTML =
        '<span style="display:inline-flex;align-items:center;gap:0.3rem;color:#15803d;font-weight:700;">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true" style="width:0.95rem;height:0.95rem;fill:currentColor;">' +
        '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-4 8a1.2 1.2 0 1 1 0-2.4A1.2 1.2 0 0 1 8 10zm8 0a1.2 1.2 0 1 1 0-2.4A1.2 1.2 0 0 1 16 10zm-8.4 3.5a.9.9 0 0 1 1.3 0c.8.8 1.9 1.2 3.1 1.2s2.3-.4 3.1-1.2a.9.9 0 0 1 1.3 1.3A6.15 6.15 0 0 1 12 16.5a6.15 6.15 0 0 1-4.4-1.7.9.9 0 0 1 0-1.3z"/>' +
        '</svg>Angemeldet</span>';
      return;
    }
    tabLabel.innerHTML =
      '<span style="display:inline-flex;align-items:center;gap:0.3rem;color:#dc2626;font-weight:700;">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true" style="width:0.95rem;height:0.95rem;fill:currentColor;">' +
      '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-4 8a1.2 1.2 0 1 1 0-2.4A1.2 1.2 0 0 1 8 10zm8 0a1.2 1.2 0 1 1 0-2.4A1.2 1.2 0 0 1 16 10zm.4 6a.9.9 0 0 1-1.3 0c-.8-.8-1.9-1.2-3.1-1.2s-2.3.4-3.1 1.2A.9.9 0 1 1 7.6 14.7 6.15 6.15 0 0 1 12 13c1.7 0 3.2.6 4.4 1.7a.9.9 0 0 1 0 1.3z"/>' +
      '</svg>Bitte anmelden</span>';
  }

  function getCountsFromStateLike(stateLike) {
    const categories = Array.isArray(stateLike && stateLike.categories) ? stateLike.categories : [];
    let pools = 0;
    categories.forEach((cat) => {
      if (Array.isArray(cat && cat.pools)) pools += cat.pools.length;
    });
    return { categories: categories.length, pools };
  }

  function refreshAppViews() {
    if (typeof global.renderMultiPoolList === 'function') global.renderMultiPoolList();
    if (typeof global.renderSessionList === 'function') global.renderSessionList();
    if (typeof global.newDistribution === 'function') global.newDistribution();
    if (typeof global.renderCategories === 'function') global.renderCategories();
    if (typeof global.renderOverview === 'function') global.renderOverview();
  }

  function switchStorageScopeForUser(user) {
    if (typeof global.setStorageScope !== 'function') return;
    const storageId = user && (authState.storageUserId || user.id);
    const scope = storageId ? `user:${storageId}` : SIGNED_OUT_SCOPE;
    global.setStorageScope(scope);
    refreshAppViews();
  }

  function renderAuthState() {
    const userLabel = document.getElementById('authUserLabel');
    const tabLabel = document.getElementById('authTabLabel');
    const emailInput = document.getElementById('authEmail');
    const passwordInput = document.getElementById('authPassword');
    const signInBtn = document.getElementById('signInBtn');
    const signUpBtn = document.getElementById('signUpBtn');
    const signOutBtn = document.getElementById('signOutBtn');
    const loadBtn = document.getElementById('cloudLoadBtn');
    const saveBtn = document.getElementById('cloudSaveBtn');

    const acceptingInvite = !!inviteToken;
    const loggedIn = !!authState.user;
    const displayName = loggedIn ? displayNameFromUser(authState.user) : '';
    if (userLabel) {
      userLabel.textContent = loggedIn ? `Angemeldet: ${displayName}` : 'Nicht angemeldet.';
    }
    renderAuthTabLabel(tabLabel, loggedIn);
    if (emailInput) {
      emailInput.hidden = acceptingInvite;
      emailInput.disabled = loggedIn || acceptingInvite;
      const label = emailInput.labels?.[0];
      if (label) label.hidden = acceptingInvite;
    }
    if (passwordInput) {
      passwordInput.disabled = loggedIn;
      passwordInput.autocomplete = acceptingInvite ? 'new-password' : 'current-password';
    }
    if (signInBtn) {
      signInBtn.disabled = loggedIn;
      signInBtn.textContent = acceptingInvite ? 'Einladung annehmen' : 'Anmelden';
    }
    if (signUpBtn) {
      signUpBtn.disabled = loggedIn || acceptingInvite;
      signUpBtn.hidden = acceptingInvite;
    }
    if (signOutBtn) signOutBtn.disabled = !loggedIn;
    if (loadBtn) loadBtn.disabled = !loggedIn; // Legacy fallback (if old UI is cached)
    if (saveBtn) saveBtn.disabled = !loggedIn; // Legacy fallback (if old UI is cached)

    if (!loggedIn) {
      setSyncStatus('Nicht verbunden', 'info');
    } else if (!navigator.onLine) {
      setSyncStatus('Offline - warte auf Verbindung', 'error');
    }
  }

  async function applySession(user) {
    isHydratingCloudState = true;
    try {
      authState.user = user;
      authState.storageUserId = null;
      pendingSave = false;
      clearTimeout(autoSaveTimer);
      switchStorageScopeForUser(user);
      renderAuthState();
      if (user) return await syncCloudStateWithRetry(false);
      return null;
    } finally {
      isHydratingCloudState = false;
    }
  }

  function clearPassword() {
    const field = document.getElementById('authPassword');
    if (field) field.value = '';
  }

  async function signIn() {
    const { email, password } = readCredentials();
    if (inviteToken && password.length < 6) {
      setAuthStatus('Wähle ein Passwort mit mindestens 6 Zeichen.', true);
      return;
    }
    if (!inviteToken && (!email || !password)) {
      setAuthStatus('Bitte E-Mail-Adresse und Passwort eingeben.', true);
      return;
    }
    try {
      const user = inviteToken ? await acceptInvite(inviteToken, password) : await login(email, password);
      inviteToken = null;
      clearPassword();
      const result = await applySession(user);
      if (result?.ok) {
        setAuthStatus(result.loaded ? 'Anmeldung erfolgreich. Cloud-Stand geladen.' : 'Anmeldung erfolgreich.', false);
      }
    } catch (error) {
      const action = inviteToken ? 'Einladung konnte nicht angenommen werden' : 'Anmeldung fehlgeschlagen';
      setAuthStatus(`${action}: ${mapAuthErrorMessage(error)}`, true);
    }
  }

  async function signUp() {
    const { email, password } = readCredentials();
    if (!email || password.length < 6) {
      setAuthStatus('Bitte eine E-Mail-Adresse und ein Passwort mit mindestens 6 Zeichen eingeben.', true);
      return;
    }
    try {
      await signup(email, password);
      clearPassword();
      setAuthStatus('Bitte bestätige die Anmeldung über den Link in deiner E-Mail.', false);
    } catch (error) {
      setAuthStatus(`Registrierung fehlgeschlagen: ${mapAuthErrorMessage(error)}`, true);
    }
  }

  async function signOut() {
    try {
      await logout();
      clearPassword();
      await applySession(null);
      setAuthStatus('Abgemeldet.', false);
    } catch (error) {
      setAuthStatus(`Abmeldung fehlgeschlagen: ${mapAuthErrorMessage(error)}`, true);
    }
  }

  async function saveCloudState(options = {}) {
    const silent = !!options.silent;
    if (!authState.user) {
      if (!silent) setAuthStatus('Bitte zuerst anmelden.', true);
      return;
    }
    if (!navigator.onLine) {
      pendingSave = true;
      setSyncStatus('Offline - Änderungen werden später synchronisiert', 'error');
      return;
    }
    if (isSaving) {
      pendingSave = true;
      return;
    }

    const currentState =
      typeof global.getState === 'function'
        ? global.getState()
        : global.state && typeof global.state === 'object'
          ? global.state
          : null;

    if (!currentState) {
      if (!silent) setAuthStatus('Lokaler Zustand konnte nicht gelesen werden.', true);
      return;
    }

    const currentUserId = authState.user.id;
    isSaving = true;
    pendingSave = false;
    setSyncStatus('Synchronisiere ...', 'info');
    try {
      await cloudRequest('PUT', currentState);
      if (authState.user?.id !== currentUserId) return;
      setSyncStatus(`Synchronisiert um ${formatTime(Date.now())}`, 'success');
      if (!silent) setAuthStatus('Cloud speichern erfolgreich.', false);
    } catch (error) {
      if (authState.user?.id !== currentUserId) return;
      pendingSave = true;
      setSyncStatus('Synchronisierung fehlgeschlagen', 'error');
      if (!silent) setAuthStatus(`Cloud speichern fehlgeschlagen: ${mapAuthErrorMessage(error)}`, true);
      return;
    } finally {
      isSaving = false;
    }
    if (pendingSave) void saveCloudState({ silent: true });
  }

  async function loadCloudState(options = {}) {
    const silent = !!options.silent;
    if (!authState.user) {
      if (!silent) setAuthStatus('Bitte zuerst anmelden.', true);
      return { ok: false, loaded: false, reason: 'not_authenticated' };
    }

    const currentUserId = authState.user.id;
    let data;
    try {
      ({ state: data } = await cloudRequest('GET'));
    } catch (error) {
      if (!silent) setAuthStatus(`Cloud laden fehlgeschlagen: ${mapAuthErrorMessage(error)}`, true);
      setSyncStatus('Cloud-Stand konnte nicht geladen werden', 'error');
      return { ok: false, loaded: false, reason: 'query_error', error };
    }
    if (authState.user?.id !== currentUserId) {
      return { ok: false, loaded: false, reason: 'not_authenticated' };
    }
    if (data?.source_user_id && authState.storageUserId !== data.source_user_id) {
      authState.storageUserId = data.source_user_id;
      switchStorageScopeForUser(authState.user);
    }
    if (!data || !data.app_state) {
      if (!silent) setAuthStatus('Kein Cloud-Stand vorhanden.', false);
      setSyncStatus('Keine Cloud-Daten vorhanden', 'info');
      return { ok: true, loaded: false, reason: 'empty' };
    }

    try {
      const cloudCounts = getCountsFromStateLike(data.app_state);
      const localState =
        typeof global.getState === 'function'
          ? global.getState()
          : global.state && typeof global.state === 'object'
            ? global.state
            : null;
      const localCounts = getCountsFromStateLike(localState);
      const localUpdatedAt =
        typeof global.getLocalStateUpdatedAt === 'function' ? global.getLocalStateUpdatedAt() : 0;
      const remoteUpdatedAt = Date.parse(String(data.updated_at || ''));
      const hasLocalData = localCounts.categories > 0 || localCounts.pools > 0;
      const hasRemoteTimestamp = Number.isFinite(remoteUpdatedAt) && remoteUpdatedAt > 0;

      if (
        hasLocalData &&
        localUpdatedAt > 0 &&
        hasRemoteTimestamp &&
        localUpdatedAt > remoteUpdatedAt + 1000
      ) {
        setSyncStatus(
          `Lokaler Stand (${localCounts.categories}K/${localCounts.pools}P) ist neuer als Cloud - lokaler Stand bleibt aktiv`,
          'info'
        );
        saveCloudState({ silent: true });
        return { ok: true, loaded: false, reason: 'local_newer' };
      }

      if (typeof global.applyImportedState !== 'function') {
        setSyncStatus(`Verbunden (${cloudCounts.categories}K/${cloudCounts.pools}P in Cloud)`, 'success');
        return { ok: true, loaded: false, reason: 'no_state_target' };
      }
      isApplyingRemoteState = true;
      global.applyImportedState(data.app_state);
      refreshAppViews();
      const appliedState =
        typeof global.getState === 'function'
          ? global.getState()
          : global.state && typeof global.state === 'object'
            ? global.state
            : null;
      const appliedCounts = getCountsFromStateLike(appliedState);
      setSyncStatus(
        `Synchronisiert ${cloudCounts.categories}K/${cloudCounts.pools}P -> ${appliedCounts.categories}K/${appliedCounts.pools}P um ${formatTime(Date.now())}`,
        'success'
      );
      if (!silent) setAuthStatus('Cloud-Stand geladen.', false);
      return { ok: true, loaded: true, reason: 'loaded' };
    } catch (e) {
      if (!silent) setAuthStatus(`Cloud-Daten ungültig: ${e.message}`, true);
      setSyncStatus('Cloud-Daten ungültig', 'error');
      return { ok: false, loaded: false, reason: 'invalid_data', error: e };
    } finally {
      isApplyingRemoteState = false;
    }
  }

  function scheduleAutoSave() {
    if (!authState.user || isApplyingRemoteState || isHydratingCloudState) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      saveCloudState({ silent: true });
    }, 700);
  }

  async function syncCloudStateWithRetry(silent = true, retries = 3, delayMs = 450) {
    let lastResult = { ok: false, loaded: false, reason: 'unknown' };
    for (let attempt = 0; attempt < retries; attempt++) {
      lastResult = await loadCloudState({ silent });
      if (
        lastResult &&
        lastResult.ok &&
        (lastResult.loaded || lastResult.reason === 'empty' || lastResult.reason === 'local_newer')
      ) {
        return lastResult;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (!silent) {
      setAuthStatus(`Cloud-Stand konnte nicht geladen werden: ${formatLoadFailure(lastResult)}`, true);
    }
    return lastResult;
  }

  function bindAuthEvents() {
    document.getElementById('signInBtn')?.addEventListener('click', signIn);
    document.getElementById('signUpBtn')?.addEventListener('click', signUp);
    document.getElementById('signOutBtn')?.addEventListener('click', signOut);
    document.getElementById('cloudSaveBtn')?.addEventListener('click', saveCloudState);
    document.getElementById('cloudLoadBtn')?.addEventListener('click', loadCloudState);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('fairteams:state-saved', scheduleAutoSave);
      window.addEventListener('online', () => {
        setSyncStatus('Online - synchronisiere ...', 'info');
        if (!isHydratingCloudState && (pendingSave || authState.user)) {
          saveCloudState({ silent: true });
        }
      });
      window.addEventListener('offline', () => {
        setSyncStatus('Offline - warte auf Verbindung', 'error');
      });
    }
  }

  async function bootstrap() {
    bindAuthEvents();
    switchStorageScopeForUser(null);
    try {
      if (new URLSearchParams(location.hash.slice(1)).has('invite_token') && !document.getElementById('authPassword')) {
        location.replace(`/auth${location.hash}`);
        return;
      }
      const callback = await handleAuthCallback();
      if (callback?.type === 'invite' && callback.token) {
        inviteToken = callback.token;
        await applySession(null);
        setAuthStatus('Wähle ein Passwort, um deine Einladung anzunehmen.', false);
        document.getElementById('authPassword')?.focus();
        return;
      }
      await applySession(callback?.user ?? await getUser());
    } catch (error) {
      renderAuthState();
      setAuthStatus(`Sitzung konnte nicht geladen werden: ${mapAuthErrorMessage(error)}`, true);
    }
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})(window);
