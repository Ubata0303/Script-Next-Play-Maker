// Tendency Breaker パスワード保護
// 母体：data.json をパスワードで暗号化して書き出す
// 閲覧アプリ：暗号化された data.json をパスワードで復号して表示する
// 暗号化：PBKDF2-SHA256（ランダムなsalt）で鍵を作り、AES-GCM（ランダムなIV）で暗号化
(function () {
    const ITERATIONS = 100000;
    const APP_SCOPE = (typeof location !== 'undefined' && location.pathname)
        ? location.pathname.replace(/\/[^/]*$/, '/')
        : '/';
    const PASS_KEY = 'tb-viewer-pass:' + APP_SCOPE; // フォルダ（チーム）ごとに独立保存
    const LEGACY_PASS_KEY = 'tb-viewer-pass';
    const CHECK_TS_KEY = 'tb-last-head-check:' + APP_SCOPE;
    const SELECTED_REP_KEY = 'tb-selected-report:' + APP_SCOPE;

    // ---------- 暗号化・復号 ----------
    function toB64(bytes) {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(bin);
    }
    function fromB64(b64) {
        if (typeof Uint8Array.fromBase64 === 'function') {
            try { return Uint8Array.fromBase64(b64); } catch (_) {}
        }
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
    }
    async function fromB64Async(b64) {
        if (typeof Uint8Array.fromBase64 === 'function') {
            try { return Uint8Array.fromBase64(b64); } catch (_) {}
        }
        try {
            const res = await fetch('data:application/octet-stream;base64,' + b64);
            return new Uint8Array(await res.arrayBuffer());
        } catch (_) {
            return fromB64(b64);
        }
    }
    async function deriveKey(password, salt, iterations) {
        const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
            material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
    async function encrypt(obj, password) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const key = await deriveKey(password, salt, ITERATIONS);
        const plain = new TextEncoder().encode(JSON.stringify(obj));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
        return { version: 2, enc: true, salt: toB64(salt), iv: toB64(iv), iterations: ITERATIONS, ciphertext: toB64(ct) };
    }
    async function decrypt(env, password) {
        const [key, ctBytes] = await Promise.all([
            deriveKey(password, fromB64(env.salt), env.iterations),
            fromB64Async(env.ciphertext)
        ]);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, key, ctBytes);
        return JSON.parse(new TextDecoder().decode(plain));
    }
    function cryptoAvailable() {
        return !!(window.crypto && crypto.subtle);
    }

    // ---------- 画面（パスワード入力） ----------
    const OVERLAY_CSS = 'position:fixed;inset:0;z-index:5000;background:rgba(15,23,42,0.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:Inter,-apple-system,sans-serif;';
    const BOX_CSS = 'background:#fff;border-radius:14px;padding:22px;width:100%;max-width:360px;box-shadow:0 20px 40px rgba(0,0,0,0.2);color:#0f172a;';
    const INPUT_CSS = 'width:100%;box-sizing:border-box;padding:12px;border:1px solid #cbd5e1;border-radius:8px;font-size:16px;margin-top:6px;';
    const BTN_CSS = 'padding:10px 16px;border-radius:8px;border:none;font-size:15px;font-weight:600;cursor:pointer;';

    function el(tag, css, text) {
        const e = document.createElement(tag);
        if (css) e.style.cssText = css;
        if (text) e.textContent = text;
        return e;
    }

    // 母体：書き出し用パスワードを2回入力してもらう（キャンセルで null）
    function askNewPassword() {
        return new Promise(resolve => {
            const ov = el('div', OVERLAY_CSS);
            const box = el('div', BOX_CSS);
            box.appendChild(el('h3', 'margin:0 0 6px;font-size:1.1rem;', '閲覧アプリ用のパスワード'));
            box.appendChild(el('p', 'margin:0 0 14px;font-size:0.85rem;color:#475569;line-height:1.5;', 'このパスワードを知っている人だけがスマホ版でデータを見られます。忘れると誰も見られなくなるので、控えておいてください。'));
            const p1 = el('input', INPUT_CSS); p1.type = 'password'; p1.placeholder = 'パスワード（6文字以上）'; p1.autocomplete = 'new-password';
            const p2 = el('input', INPUT_CSS); p2.type = 'password'; p2.placeholder = 'もう一度入力'; p2.autocomplete = 'new-password';
            const err = el('div', 'color:#dc2626;font-size:0.85rem;min-height:1.2em;margin-top:8px;');
            const row = el('div', 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px;');
            const cancel = el('button', BTN_CSS + 'background:#e2e8f0;color:#0f172a;', 'キャンセル');
            const ok = el('button', BTN_CSS + 'background:#3b82f6;color:#fff;', '暗号化して書き出す');
            row.append(cancel, ok);
            box.append(p1, p2, err, row);
            ov.appendChild(box);
            document.body.appendChild(ov);
            p1.focus();
            const close = v => { ov.remove(); resolve(v); };
            cancel.onclick = () => close(null);
            const submit = () => {
                if (p1.value.length < 6) { err.textContent = '6文字以上で入力してください。'; return; }
                if (p1.value !== p2.value) { err.textContent = '2回のパスワードが一致しません。'; return; }
                close(p1.value);
            };
            ok.onclick = submit;
            p2.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
        });
    }

    // 閲覧アプリ：パスワード入力画面。check(password) が true を返すまで繰り返す
    function askPassword(check) {
        return new Promise(resolve => {
            const ov = el('div', OVERLAY_CSS + 'background:#f1f5f9;');
            const box = el('div', BOX_CSS);
            box.appendChild(el('h3', 'margin:0 0 6px;font-size:1.2rem;', 'Tendency Breaker'));
            box.appendChild(el('p', 'margin:0 0 14px;font-size:0.9rem;color:#475569;', 'パスワードを入力してください。'));
            const form = el('form', '');
            const p = el('input', INPUT_CSS); p.type = 'password'; p.placeholder = 'パスワード'; p.autocomplete = 'current-password';
            const label = el('label', 'display:flex;align-items:center;gap:8px;margin-top:12px;font-size:0.9rem;color:#334155;');
            const remember = el('input', 'width:18px;height:18px;'); remember.type = 'checkbox';
            label.append(remember, document.createTextNode('この端末に保存する（次から入力不要）'));
            const err = el('div', 'color:#dc2626;font-size:0.85rem;min-height:1.2em;margin-top:8px;');
            const ok = el('button', BTN_CSS + 'background:#3b82f6;color:#fff;width:100%;margin-top:8px;', '開く');
            ok.type = 'submit';
            form.append(p, label, err, ok);
            box.appendChild(form);
            ov.appendChild(box);
            document.body.appendChild(ov);
            p.focus();
            form.addEventListener('submit', async e => {
                e.preventDefault();
                if (!p.value) return;
                ok.disabled = true; ok.textContent = '確認中...'; err.textContent = '';
                const good = await check(p.value, remember.checked);
                if (good) { ov.remove(); resolve(); return; }
                ok.disabled = false; ok.textContent = '開く';
                err.textContent = 'パスワードが違います。もう一度入力してください。';
                p.select();
            });
        });
    }

    // ---------- 閲覧アプリ：data.json の取得（高速キャッシュ対応・チーム別完全分離） ----------
    const CACHE_DB = 'tb-viewer-cache-db:' + APP_SCOPE;
    const CACHE_STORE = 'cache';

    function openCacheDb() {
        return new Promise((resolve, reject) => {
            if (typeof indexedDB === 'undefined') return reject(new Error('no idb'));
            try {
                const req = indexedDB.open(CACHE_DB, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE);
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            } catch (e) { reject(e); }
        });
    }
    function cacheGet(key) {
        return openCacheDb().then(db => new Promise((resolve) => {
            const tx = db.transaction(CACHE_STORE, 'readonly');
            const req = tx.objectStore(CACHE_STORE).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        })).catch(() => null);
    }
    function cacheSet(entries) {
        return openCacheDb().then(db => new Promise((resolve) => {
            const tx = db.transaction(CACHE_STORE, 'readwrite');
            const st = tx.objectStore(CACHE_STORE);
            for (const [k, v] of Object.entries(entries)) {
                if (v === null || v === undefined) st.delete(k);
                else st.put(v, k);
            }
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        })).catch(() => false);
    }
    function cacheClear() {
        return openCacheDb().then(db => {
            const tx = db.transaction(CACHE_STORE, 'readwrite');
            tx.objectStore(CACHE_STORE).clear();
        }).catch(() => {});
    }

    function getSaved() {
        try {
            return sessionStorage.getItem(PASS_KEY) ||
                localStorage.getItem(PASS_KEY) ||
                sessionStorage.getItem(LEGACY_PASS_KEY) ||
                localStorage.getItem(LEGACY_PASS_KEY);
        } catch (e) { return null; }
    }
    function savePass(pw, persist) {
        try {
            sessionStorage.setItem(PASS_KEY, pw); // 同じタブ内の画面移動では聞き直さない
            if (persist) localStorage.setItem(PASS_KEY, pw);
        } catch (e) { /* 保存できなくても表示は続ける */ }
    }
    function logout() {
        try {
            sessionStorage.removeItem(PASS_KEY);
            localStorage.removeItem(PASS_KEY);
            sessionStorage.removeItem(LEGACY_PASS_KEY);
            localStorage.removeItem(LEGACY_PASS_KEY);
        } catch (e) { }
        cacheClear();
        location.reload();
    }

    function extractSig(headers) {
        if (!headers) return '';
        const etag = (headers.get('etag') || '').replace(/^W\//i, '').replace(/"/g, '').trim();
        const lm = (headers.get('last-modified') || '').trim();
        return (etag || lm) ? `${etag}|${lm}` : '';
    }

    async function saveToCache(reportId, fullData, sig) {
        try {
            const rid = reportId || 'latest';
            const diagrams = (fullData.scoutingExtra && Array.isArray(fullData.scoutingExtra.playDiagrams))
                ? fullData.scoutingExtra.playDiagrams
                : [];
            const lightCopy = Object.assign({}, fullData);
            if (lightCopy.scoutingExtra) {
                lightCopy.scoutingExtra = Object.assign({}, fullData.scoutingExtra, { playDiagrams: [] });
            }
            // 1. 軽量データ（集計・メンバー・ケイデンス）を最優先で保存完了させる（約10ms）
            await cacheSet({
                [`meta:${rid}`]: {
                    reportId: rid,
                    sig: sig || 'cached',
                    exportedAt: fullData.exportedAt || '',
                    hasDiagrams: diagrams.length > 0,
                    savedAt: Date.now()
                },
                [`light:${rid}`]: lightCopy
            });
            // 2. 図面配列は画面表示を待たせずに非同期トランザクションで保存
            cacheSet({
                [`diagrams:${rid}`]: diagrams
            });
        } catch (_) {}
    }

    const IS_EMBED = (typeof location !== 'undefined') && /[?&]embed=1\b/.test(location.search);
    const FB_PUBLISHED_ROOT = 'https://firestore.googleapis.com/v1/projects/script-maker-f829a/databases/(default)/documents/published';
    const FB_PUBLISHED_BASE = FB_PUBLISHED_ROOT + '/latest';

    let currentReportsList = [];
    let currentActiveReportId = '';

    function getSavedReportId() {
        try {
            if (typeof location !== 'undefined' && location.search) {
                const sp = new URLSearchParams(location.search);
                const qRep = sp.get('report');
                if (qRep) {
                    localStorage.setItem(SELECTED_REP_KEY, qRep);
                    return qRep;
                }
            }
        } catch (_) {}
        try { return localStorage.getItem(SELECTED_REP_KEY) || ''; } catch (_) { return ''; }
    }

    function setSavedReportId(rid) {
        currentActiveReportId = rid || '';
        try {
            if (rid) localStorage.setItem(SELECTED_REP_KEY, rid);
            else localStorage.removeItem(SELECTED_REP_KEY);
        } catch (_) {}
    }

    function emitReportsUpdated() {
        try {
            window.dispatchEvent(new CustomEvent('tb-reports-updated', {
                detail: {
                    reports: currentReportsList.slice(),
                    activeReportId: currentActiveReportId
                }
            }));
        } catch (_) {}
    }

    function selectReport(reportId) {
        if (!reportId || reportId === currentActiveReportId) return;
        setSavedReportId(reportId);
        try { sessionStorage.removeItem(CHECK_TS_KEY); } catch (_) {}
        try {
            const url = new URL(location.href);
            url.searchParams.delete('report');
            location.href = url.href;
        } catch (_) {
            location.reload();
        }
    }

    if (IS_EMBED) {
        const st = document.createElement('style');
        st.textContent = [
            '.sidebar, .tb-nav, .tb-menu-bar, .tb-mobile-header, .tbm-bar, .tbm-spacer, #tb-logout-btn { display: none !important; }',
            'body { padding: 8px 14px 24px !important; background: #ffffff !important; min-height: auto !important; display: block !important; }',
            '.app-container { display: block !important; width: 100% !important; max-width: 100% !important; height: auto !important; overflow: visible !important; padding: 8px 12px 20px !important; border: none !important; box-shadow: none !important; }',
            '.container { max-width: 100% !important; width: 100% !important; }',
            '.main-content { margin-left: 0 !important; width: 100% !important; max-width: 100% !important; padding: 8px 10px 20px !important; overflow: visible !important; }',
            '.filter-card { position: sticky !important; top: 0 !important; border-radius: 0 0 14px 14px !important; box-shadow: 0 6px 16px rgba(15,23,42,0.08) !important; }'
        ].join('\n');
        (document.head || document.documentElement).appendChild(st);

        // Notify parent iframe container of content height to avoid double scrollbars on PC
        const isPlayPageEmbed = /play\.html/i.test(location.pathname);
        if (!isPlayPageEmbed && window.parent && window.parent !== window) {
            const targetOrigin = location.protocol === 'file:' ? '*' : location.origin;
            let lastSentH = 0;
            const postHeight = () => {
                try {
                    const bodyH = document.body ? document.body.scrollHeight : 0;
                    const docH = document.documentElement ? document.documentElement.scrollHeight : 0;
                    const h = Math.max(bodyH, docH);
                    if (h > 100 && Math.abs(h - lastSentH) > 6) {
                        lastSentH = h;
                        window.parent.postMessage({ type: 'SCOUT_MASTER_EMBED_HEIGHT', height: h }, targetOrigin);
                    }
                } catch (_) {}
            };
            window.addEventListener('load', () => {
                postHeight();
                setTimeout(postHeight, 300);
                setTimeout(postHeight, 1000);
            });
            if (typeof ResizeObserver !== 'undefined') {
                const startRo = () => {
                    if (!document.body) return;
                    new ResizeObserver(() => postHeight()).observe(document.body);
                };
                if (document.body) startRo();
                else document.addEventListener('DOMContentLoaded', startRo);
            }
        }
    }

    function requestEmbedDataFromParent() {
        return new Promise((resolve, reject) => {
            try {
                if (window.parent && window.parent !== window && window.parent.__SCOUT_MASTER_BRIDGE_DATA) {
                    resolve(window.parent.__SCOUT_MASTER_BRIDGE_DATA);
                    return;
                }
            } catch (_) {}
            let done = false;
            const timer = setTimeout(() => {
                if (!done) { done = true; window.removeEventListener('message', onMsg); reject(new Error('親画面からのデータ待機がタイムアウトしました')); }
            }, 8000);
            const isFileProto = location.protocol === 'file:';
            function onMsg(ev) {
                if (!ev || ev.source !== window.parent) return;
                if (!isFileProto && ev.origin !== location.origin) return;
                if (ev.data && ev.data.type === 'SCOUT_MASTER_DATA' && ev.data.payload) {
                    done = true;
                    clearTimeout(timer);
                    window.removeEventListener('message', onMsg);
                    resolve(ev.data.payload);
                }
            }
            window.addEventListener('message', onMsg);
            try { window.parent.postMessage({ type: 'SCOUT_MASTER_REQ_DATA' }, isFileProto ? '*' : location.origin); } catch (_) {}
        });
    }

    function readFsField(f) {
        if (!f) return null;
        if (f.stringValue !== undefined) return f.stringValue;
        if (f.integerValue !== undefined) return Number(f.integerValue);
        if (f.doubleValue !== undefined) return Number(f.doubleValue);
        if (f.booleanValue !== undefined) return !!f.booleanValue;
        return null;
    }

    async function fetchFirebaseMeta() {
        const res = await fetch(FB_PUBLISHED_BASE, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`配信データの取得に失敗しました (HTTP ${res.status})`);
        const doc = await res.json();
        const f = doc.fields || {};
        let reports = [];
        const reportsJson = readFsField(f.reportsJson);
        if (typeof reportsJson === 'string' && reportsJson.trim()) {
            try {
                const parsed = JSON.parse(reportsJson);
                if (Array.isArray(parsed)) reports = parsed.filter(r => r && r.id && Number(r.chunkCount) > 0);
            } catch (_) {}
        }
        if (!reports.length) {
            const legacyCount = Number(readFsField(f.chunkCount) || 0);
            if (legacyCount > 0) {
                reports = [{
                    id: 'latest',
                    title: String(readFsField(f.teamName) || 'Scouting Report'),
                    chunkCount: legacyCount,
                    updatedAt: String(readFsField(f.updatedAt) || ''),
                    publishedAt: String(readFsField(f.publishedAt) || '')
                }];
            }
        }
        const defaultReportId = String(readFsField(f.defaultReportId) || (reports[0] && reports[0].id) || '');
        return {
            updatedAt: String(readFsField(f.updatedAt) || ''),
            defaultReportId,
            reports
        };
    }

    async function fetchFirebasePayload(reportMeta) {
        const cnt = Number(reportMeta && reportMeta.chunkCount) || 0;
        const rid = (reportMeta && reportMeta.id) || 'latest';
        if (!cnt) throw new Error('配信データが空です。Scout Workflow から配信を実行してください。');
        const docUrl = `${FB_PUBLISHED_ROOT}/${encodeURIComponent(rid)}`;
        const parts = await Promise.all(
            Array.from({ length: cnt }, (_, i) =>
                fetch(`${docUrl}/chunks/c_${i}`, { cache: 'no-cache' })
                    .then(r => { if (!r.ok) throw new Error(`chunk ${i} HTTP ${r.status}`); return r.json(); })
                    .then(d => readFsField(d.fields && d.fields.data) || '')
            )
        );
        return JSON.parse(parts.join(''));
    }

    function pickTargetReport(reports, defaultReportId, preferredId) {
        if (!Array.isArray(reports) || !reports.length) return null;
        if (preferredId) {
            const hit = reports.find(r => r.id === preferredId);
            if (hit) return hit;
        }
        if (defaultReportId) {
            const def = reports.find(r => r.id === defaultReportId);
            if (def) return def;
        }
        return reports[0];
    }

    function checkUpdateInBackground(activeRid, cachedMeta, savedPass) {
        if (IS_EMBED || !savedPass || !cachedMeta) return;
        try {
            const lastCheck = parseInt(sessionStorage.getItem(CHECK_TS_KEY) || '0', 10);
            if (Date.now() - lastCheck < 300000) return; // 5分以内は再チェック不要（通信量・読取回数削減）
            sessionStorage.setItem(CHECK_TS_KEY, String(Date.now()));
        } catch (_) {}

        setTimeout(async () => {
            try {
                const fbMeta = await fetchFirebaseMeta();
                if (!fbMeta.reports.length) return;
                currentReportsList = fbMeta.reports;
                await cacheSet({
                    reports_manifest: {
                        reports: fbMeta.reports,
                        defaultReportId: fbMeta.defaultReportId,
                        updatedAt: fbMeta.updatedAt
                    }
                });
                emitReportsUpdated();

                const target = pickTargetReport(fbMeta.reports, fbMeta.defaultReportId, activeRid);
                if (!target) return;
                if (target.id !== activeRid) {
                    setSavedReportId(target.id);
                    location.reload();
                    return;
                }
                const remoteSig = String(target.updatedAt || fbMeta.updatedAt || '');
                if (!remoteSig || !cachedMeta.sig || cachedMeta.sig === 'cached' || remoteSig === cachedMeta.sig) {
                    if (remoteSig && cachedMeta.sig === 'cached') {
                        cachedMeta.sig = remoteSig;
                        cacheSet({ [`meta:${activeRid}`]: cachedMeta });
                    }
                    return;
                }
                const payload = await fetchFirebasePayload(target);
                const fresh = payload.enc ? await decrypt(payload, savedPass) : payload;
                if (fresh) {
                    await saveToCache(target.id, fresh, remoteSig);
                    if (fresh.exportedAt && fresh.exportedAt !== cachedMeta.exportedAt) {
                        location.reload();
                    }
                }
            } catch (_) {}
        }, 600);
    }

    let published = null;
    let publishedPromise = null;

    async function getPublished() {
        if (published) return published;
        if (publishedPromise) return publishedPromise;

        publishedPromise = (async () => {
            if (IS_EMBED) {
                published = await requestEmbedDataFromParent();
                return published;
            }

            const isPlayPage = /(play|livereport)/i.test(location.pathname) || !!document.getElementById('play-grid') || !!document.getElementById('clipsList');
            const saved = getSaved();
            const preferredId = getSavedReportId();

            // パスワード保存済みなら、通信を一切待たずにIndexedDBから即座（0.05秒）に復元
            if (saved) {
                try {
                    const manifest = await cacheGet('reports_manifest');
                    if (manifest && Array.isArray(manifest.reports) && manifest.reports.length) {
                        currentReportsList = manifest.reports;
                        const cachedTarget = pickTargetReport(manifest.reports, manifest.defaultReportId, preferredId);
                        const rid = cachedTarget ? cachedTarget.id : (preferredId || 'latest');
                        const [cachedMeta, light] = await Promise.all([cacheGet(`meta:${rid}`), cacheGet(`light:${rid}`)]);
                        if (light) {
                            let ready = true;
                            if (isPlayPage && cachedMeta && cachedMeta.hasDiagrams) {
                                const diagrams = await cacheGet(`diagrams:${rid}`);
                                if (Array.isArray(diagrams) && diagrams.length > 0) {
                                    if (light.scoutingExtra) light.scoutingExtra.playDiagrams = diagrams;
                                } else {
                                    ready = false;
                                }
                            }
                            if (ready) {
                                setSavedReportId(rid);
                                emitReportsUpdated();
                                published = light;
                                published.__encrypted = true;
                                addLogoutButton();
                                checkUpdateInBackground(rid, cachedMeta, saved);
                                return published;
                            }
                        }
                    }
                } catch (_) {}
            }

            const fbMeta = await fetchFirebaseMeta();
            if (!fbMeta.reports.length) {
                throw new Error('配信データが空です。Scout Workflow から配信を実行してください。');
            }
            currentReportsList = fbMeta.reports;
            await cacheSet({
                reports_manifest: {
                    reports: fbMeta.reports,
                    defaultReportId: fbMeta.defaultReportId,
                    updatedAt: fbMeta.updatedAt
                }
            });

            const targetReport = pickTargetReport(fbMeta.reports, fbMeta.defaultReportId, preferredId);
            const targetId = targetReport.id;
            setSavedReportId(targetId);
            emitReportsUpdated();

            const remoteSig = String(targetReport.updatedAt || fbMeta.updatedAt || '');
            const payload = await fetchFirebasePayload(targetReport);
            if (!payload.enc) return (published = payload);
            if (!cryptoAvailable()) throw new Error('この接続では暗号を解除できません（https で開いてください）。');

            if (saved) {
                try { published = await decrypt(payload, saved); savePass(saved, false); }
                catch (e) { try { localStorage.removeItem(PASS_KEY); sessionStorage.removeItem(PASS_KEY); } catch (_) { } }
            }
            if (!published) {
                await askPassword(async (pw, persist) => {
                    try { published = await decrypt(payload, pw); savePass(pw, persist); return true; }
                    catch (e) { return false; }
                });
            }
            published.__encrypted = true;
            addLogoutButton();

            try { sessionStorage.setItem(CHECK_TS_KEY, String(Date.now())); } catch (_) {}
            await saveToCache(targetId, published, remoteSig || String(payload.salt || ''));

            return published;
        })();

        try {
            return await publishedPromise;
        } catch (err) {
            publishedPromise = null;
            throw err;
        }
    }

    function addLogoutButton() {
        if (document.getElementById('tb-logout-btn')) return;
        const btn = el('button', 'padding:4px 10px;border-radius:6px;border:1px solid #cbd5e1;background:#fff;color:#334155;font:500 0.8rem Inter,sans-serif;cursor:pointer;', 'ログアウト');
        btn.id = 'tb-logout-btn';
        btn.onclick = logout;
        const place = () => {
            const host = document.getElementById('tb-shared-banner') || (document.getElementById('viewer-status') || {}).parentElement;
            if (host) { btn.style.marginLeft = 'auto'; host.appendChild(btn); }
            else { btn.style.cssText += 'position:fixed;right:12px;bottom:12px;z-index:4000;'; document.body.appendChild(btn); }
        };
        // バナーが作られた後に置く
        setTimeout(place, 0);
    }

    window.TBSecure = {
        encrypt,
        decrypt,
        askNewPassword,
        getPublished,
        cryptoAvailable,
        logout,
        selectReport,
        getReports: () => ({ reports: currentReportsList.slice(), activeReportId: currentActiveReportId })
    };
})();
