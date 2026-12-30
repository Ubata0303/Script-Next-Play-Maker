/* ==========================================================================
   SCOUT WORKFLOW - MASTER SCOUTING REPORT BRIDGE & FIREBASE MOBILE PUBLISHER
   Embeds original Tendency sumaho (viewer/) pages 1:1 without changing UI/UX
   ========================================================================== */
(function () {
  "use strict";

  const MASTER_CHUNK_SIZE = 550000;
  const PASS_REMEMBER_KEY = "scout_master_publish_pw_v1";

  const TAB_URLS = {
    tendency: "viewer/index.html?view=tendency&embed=1",
    passzone: "viewer/passzone.html?embed=1",
    diagram:  "viewer/play.html?embed=1",
    member:   "viewer/member.html?embed=1",
    cadence:  "viewer/cadence.html?embed=1"
  };

  const MASTER_STATE = {
    activeTab: "dashboard",
    targetGames: new Set(), // empty = all imported games
    extra: null,            // { teamName, memberList, cadence, cadencePages }
    savedReports: [],       // [{ id, title, games: [], createdAt, updatedAt }]
    activeReportId: null,   // selected savedReport.id or null (unsaved ad-hoc)
    publishedIds: new Set(),
    publishedMap: new Map(),
    loadedWsId: null,
    cachedBridgePayload: null,
    cachedBridgeSig: "",
    needsReloadOnShow: false
  };

  function isReportViewVisible() {
    const vr = document.getElementById("viewReport");
    return !!(vr && vr.classList.contains("active"));
  }

  function getLocalExtraStorageKey(wsId) {
    return "scout_master_extra_local_" + (wsId || "default");
  }

  function getLocalReportsStorageKey(wsId) {
    return "scout_master_saved_reports_" + (wsId || "default");
  }

  function newReportId() {
    return `rep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  function getActiveSavedReport() {
    if (!MASTER_STATE.activeReportId) return null;
    return MASTER_STATE.savedReports.find(r => r.id === MASTER_STATE.activeReportId) || null;
  }

  function isActiveReportDirty() {
    const rep = getActiveSavedReport();
    if (!rep) return false;
    const savedSorted = [...new Set(Array.isArray(rep.games) ? rep.games : [])].sort().join("|");
    const curSorted = [...MASTER_STATE.targetGames].sort().join("|");
    return savedSorted !== curSorted;
  }

  function resolveRunPassForReport(p) {
    const ptD = String((p && p.play_type_d) || "").trim();
    const pt = String((p && p.type) || "").trim();
    if (/^run$/i.test(ptD)) return "Run";
    if (/^pass$/i.test(ptD)) return "Pass";
    if (/^run$/i.test(pt) || /run/i.test(pt)) return "Run";
    if (/^pass$/i.test(pt) || /pass/i.test(pt)) return "Pass";
    if (/run/i.test(ptD)) return "Run";
    if (/pass/i.test(ptD)) return "Pass";
    return pt || "";
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function toB64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function strToB64Utf8(str) {
    return toB64(new TextEncoder().encode(str));
  }

  function getAllOffensePlays() {
    if (typeof RAW_DATA === "undefined" || !Array.isArray(RAW_DATA)) return [];
    return RAW_DATA.filter(p => !p.odk || String(p.odk).toUpperCase() === "O");
  }

  function getTargetPlays() {
    const all = getAllOffensePlays();
    if (!MASTER_STATE.targetGames.size) return all;
    return all.filter(p => MASTER_STATE.targetGames.has(p.game));
  }

  function getImportedGames() {
    return [...new Set(getAllOffensePlays().map(p => p.game).filter(Boolean))].sort();
  }

  function getWorkspaceName() {
    try {
      if (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId && Array.isArray(CLOUD_STATE.workspaces)) {
        const ws = CLOUD_STATE.workspaces.find(w => w.id === CLOUD_STATE.wsId);
        if (ws && ws.name) return ws.name;
      }
    } catch (_) {}
    return (MASTER_STATE.extra && MASTER_STATE.extra.teamName) || "Scouting Report";
  }

  function getAllLiveDrawings() {
    if (typeof DRAWING_STORE !== "undefined" && Array.isArray(DRAWING_STORE.list)) {
      return DRAWING_STORE.list;
    }
    return [];
  }

  function getTargetDrawings() {
    const all = getAllLiveDrawings();
    if (!MASTER_STATE.targetGames.size) return all;
    return all.filter(d => {
      const g = d.game || (d.src ? String(d.src).replace(/\s*#\s*\d+.*$/, "").trim() : "");
      return MASTER_STATE.targetGames.has(g);
    });
  }

  /* ==================== BUILD 100% COMPATIBLE TENDENCY BREAKER PAYLOAD ==================== */
  function buildXlsxFileEntries(plays, teamName) {
    if (!plays.length || typeof XLSX === "undefined") return [];
    // Group by game so Tendency Breaker's per-game analysis works identically
    const byGame = new Map();
    plays.forEach(p => {
      const g = p.game || "Game";
      const rp = resolveRunPassForReport(p);
      const yl = p.yard_ln != null ? p.yard_ln : "";
      if (!byGame.has(g)) byGame.set(g, []);
      byGame.get(g).push({
        "OF PLAY#": p.play != null ? p.play : "",
        "ODK": p.odk || "O",
        "DN": p.dn != null ? p.dn : "",
        "DIST": p.dist != null ? p.dist : "",
        "YARD LN": yl,
        "BALL ON": yl,
        "HASH": p.hash || "",
        "PERSONNEL": p.personnel || "",
        "OFF FORM": p.raw_form || p.form || "",
        "MOTION": p.motion || "",
        "OFF PLAY": p.off_play || "",
        "PLAY TYPE": rp,
        "PLAY TYPE(D)": rp,
        "GN/LS": p.gain != null ? p.gain : 0,
        "ZONE": p.pass_zone != null ? p.pass_zone : "",
        "OPP TEAM": g
      });
    });

    const entries = [];
    byGame.forEach((rows, gName) => {
      const ws = XLSX.utils.json_to_sheet(rows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
      const out = XLSX.write(wb, { bookType: "xlsx", type: "array" });
      entries.push({
        name: `${gName}.xlsx`,
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        b64: toB64(new Uint8Array(out))
      });
    });
    return entries;
  }

  function buildPlayDiagramsFromDraw(drawings, plays) {
    if (!drawings.length || typeof renderScoutDrawingSvg !== "function") return [];
    const playByNorm = new Map();
    plays.forEach(p => {
      const nk = typeof normalizeDrawingKey === "function" ? normalizeDrawingKey(p.src || "") : String(p.src || "").toLowerCase();
      if (nk && !playByNorm.has(nk)) playByNorm.set(nk, p);
    });

    const serializer = new XMLSerializer();
    const out = [];
    drawings.forEach((d, idx) => {
      if (!d || !Array.isArray(d.elements)) return;
      const gName = d.game || (d.src ? String(d.src).replace(/\s*#\s*\d+.*$/, "").trim() : "");
      const nk = typeof normalizeDrawingKey === "function" ? normalizeDrawingKey(d.src || "") : String(d.src || "").toLowerCase();
      const pr = nk ? playByNorm.get(nk) : null;
      const playNum = String(d.playNum || (pr ? pr.play : "") || (idx + 1)).replace(/^#/, "");
      const dn = pr && pr.dn != null ? String(pr.dn) : "";
      const dist = pr && pr.dist != null ? String(pr.dist) : "";
      const downDist = (dn && dist) ? `${dn}-${dist}` : (d.situation || "");
      const freshTitle = typeof buildFreshDrawingTitle === "function"
        ? buildFreshDrawingTitle(d.src || "", d)
        : (d.titleLine || d.src || "");

      const svg = renderScoutDrawingSvg(d, freshTitle);
      svg.setAttribute("width", "1188");
      svg.setAttribute("height", "840");
      const svgStr = serializer.serializeToString(svg);
      const dataUrl = "data:image/svg+xml;base64," + strToB64Utf8(svgStr);

      out.push({
        id: d.id || `draw_${idx}`,
        gameName: gName,
        playNum: playNum,
        page: Number(d.pageIdx) || 1,
        down: dn,
        distance: dist,
        downDist: downDist,
        hash: (pr && pr.hash) || d.hash || "",
        personnel: (pr && pr.personnel) || "",
        formation: (pr && (pr.raw_form || pr.form)) || "",
        playName: (pr && pr.off_play) || d.offenseCall || d.src || "PLAY",
        headerText: freshTitle,
        cropNormalized: true,
        image: dataUrl
      });
    });

    out.sort((a, b) =>
      (a.gameName || "").localeCompare(b.gameName || "") ||
      (parseInt(a.playNum, 10) || 0) - (parseInt(b.playNum, 10) || 0) ||
      (a.page || 1) - (b.page || 1)
    );
    return out;
  }

  function buildTendencyGamesArray(plays) {
    if (!plays.length) return [];
    const header = [
      "OF PLAY#", "ODK", "DN", "DIST", "YARD LN", "HASH",
      "PERSONNEL", "OFF FORM", "MOTION", "OFF PLAY",
      "PLAY TYPE", "PLAY TYPE(D)", "GN/LS", "ZONE"
    ];
    const byGame = new Map();
    plays.forEach(p => {
      const g = p.game || "Game";
      const rp = resolveRunPassForReport(p);
      if (!byGame.has(g)) byGame.set(g, [header]);
      byGame.get(g).push([
        p.play != null ? p.play : "",
        p.odk || "O",
        p.dn != null ? p.dn : "",
        p.dist != null ? p.dist : "",
        p.yard_ln != null ? p.yard_ln : "",
        p.hash || "",
        p.personnel || "",
        p.raw_form || p.form || "",
        p.motion || "",
        p.off_play || "",
        rp,
        rp,
        p.gain != null ? p.gain : 0,
        p.pass_zone != null ? p.pass_zone : ""
      ]);
    });
    const out = [];
    byGame.forEach((data, gameName) => out.push({ gameName, data }));
    return out;
  }

  function buildUnifiedPayload(titleOverride) {
    const plays = getTargetPlays();
    const drawings = getTargetDrawings();
    const teamName = titleOverride || getWorkspaceName();
    const hasXlsx = typeof XLSX !== "undefined" ? 1 : 0;
    const sig = `${teamName}|${hasXlsx}|${plays.length}|${[...MASTER_STATE.targetGames].sort().join(",")}|${drawings.length}|${MASTER_STATE.extra ? JSON.stringify(MASTER_STATE.extra).length : 0}`;
    if (MASTER_STATE.cachedBridgePayload && MASTER_STATE.cachedBridgeSig === sig) {
      return MASTER_STATE.cachedBridgePayload;
    }

    const files = buildXlsxFileEntries(plays, teamName);
    const games = buildTendencyGamesArray(plays);
    const playDiagrams = buildPlayDiagramsFromDraw(drawings, plays);
    const baseExtra = MASTER_STATE.extra || {};
    const scoutingExtra = {
      _fromMaster: true,
      teamName: teamName,
      memberList: baseExtra.memberList || null,
      cadence: baseExtra.cadence || null,
      cadencePages: Array.isArray(baseExtra.cadencePages) ? baseExtra.cadencePages : [],
      playDiagrams: playDiagrams
    };

    const payload = {
      exportedAt: new Date().toISOString(),
      games: games,
      files: files,
      scoutingExtra: scoutingExtra
    };
    if (!plays.length || files.length > 0) {
      MASTER_STATE.cachedBridgePayload = payload;
      MASTER_STATE.cachedBridgeSig = sig;
    }
    window.__SCOUT_MASTER_BRIDGE_DATA = payload;
    return payload;
  }

  function invalidateBridgeCache() {
    MASTER_STATE.cachedBridgePayload = null;
    MASTER_STATE.cachedBridgeSig = "";
  }

  // Respond to iframe postMessage requests (same-origin on http(s), or child iframe on file://)
  window.addEventListener("message", ev => {
    if (!ev || !ev.data || !ev.source) return;
    const isFileProto = location.protocol === "file:";
    if (isFileProto) {
      const isChildFrame = Array.from(document.querySelectorAll("iframe")).some(f => f.contentWindow === ev.source);
      if (!isChildFrame) return;
    } else {
      if (ev.origin !== location.origin) return;
    }
    if (ev.data.type === "SCOUT_MASTER_REQ_DATA") {
      try {
        const payload = buildUnifiedPayload();
        ev.source.postMessage({ type: "SCOUT_MASTER_DATA", payload }, isFileProto ? "*" : location.origin);
      } catch (e) {
        console.warn("postMessage bridge error:", e);
      }
    } else if (ev.data.type === "SCOUT_MASTER_EMBED_HEIGHT") {
      const h = Number(ev.data.height);
      if (!isFinite(h) || h < 320) return;
      const iframes = Array.from(document.querySelectorAll("iframe.master-embed-frame"));
      const targetFrame = iframes.find(f => f.contentWindow === ev.source);
      if (targetFrame && targetFrame.dataset.autoHeight === "1") {
        targetFrame.style.height = Math.min(12000, Math.max(640, Math.ceil(h) + 24)) + "px";
      }
    }
  });

  /* ==================== 1. TARGET GAME SELECTOR ==================== */
  function renderTargetGamesBar() {
    const box = document.getElementById("masterTargetGamesBox");
    if (!box) return;
    const games = getImportedGames();
    [...MASTER_STATE.targetGames].forEach(g => { if (!games.includes(g)) MASTER_STATE.targetGames.delete(g); });

    if (!games.length) {
      box.innerHTML = '<span style="font-size:12px;color:#94A3B8;">Excelをインポートすると試合が表示されます</span>';
      return;
    }
    const allSelected = MASTER_STATE.targetGames.size === 0;
    let html = `<button type="button" class="pill ${allSelected ? "active" : ""}" data-mgame="__ALL__">全試合 (${games.length})</button>`;
    games.forEach(g => {
      const on = MASTER_STATE.targetGames.has(g);
      html += `<button type="button" class="pill ${on ? "active" : ""}" data-mgame="${esc(g)}">${esc(g)}</button>`;
    });
    box.innerHTML = html;
    box.querySelectorAll("button[data-mgame]").forEach(btn => {
      btn.onclick = () => {
        const val = btn.dataset.mgame;
        if (val === "__ALL__") {
          MASTER_STATE.targetGames.clear();
        } else {
          if (MASTER_STATE.targetGames.has(val)) MASTER_STATE.targetGames.delete(val);
          else MASTER_STATE.targetGames.add(val);
        }
        invalidateBridgeCache();
        if (typeof FILTER_STATE !== "undefined" && FILTER_STATE.games) {
          FILTER_STATE.games.clear();
          MASTER_STATE.targetGames.forEach(g => FILTER_STATE.games.add(g));
          if (typeof createGamePills === "function") createGamePills();
          if (typeof refreshView === "function") refreshView();
        }
        renderTargetGamesBar();
        renderSavedReportsBar();
        if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
      };
    });
  }

  /* ==================== 1B. SAVED REPORTS BAR (CREATE / SELECT / SAVE / RENAME / DELETE) ==================== */
  function applyTargetGamesToViews(gamesArr) {
    const imported = getImportedGames();
    MASTER_STATE.targetGames.clear();
    if (Array.isArray(gamesArr) && gamesArr.length) {
      gamesArr.forEach(g => {
        if (!imported.length || imported.includes(g)) MASTER_STATE.targetGames.add(g);
      });
    }
    invalidateBridgeCache();
    if (typeof FILTER_STATE !== "undefined" && FILTER_STATE.games) {
      FILTER_STATE.games.clear();
      MASTER_STATE.targetGames.forEach(g => FILTER_STATE.games.add(g));
      if (typeof createGamePills === "function") createGamePills();
      if (typeof refreshView === "function") refreshView();
    }
    renderTargetGamesBar();
    renderSavedReportsBar();
    if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
  }

  async function saveSavedReportsToCloud() {
    const curWs = (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId) ? CLOUD_STATE.wsId : "default";
    try {
      localStorage.setItem(getLocalReportsStorageKey(curWs), JSON.stringify(MASTER_STATE.savedReports || []));
    } catch (_) {}
    if (typeof isCloudActive !== "function" || !isCloudActive()) return;
    const wsId = CLOUD_STATE.wsId;
    if (!wsId) return;
    try {
      await CLOUD_STATE.db.collection("workspaces").doc(wsId).set({
        savedReports: MASTER_STATE.savedReports || [],
        updatedAt: Date.now()
      }, { merge: true });
    } catch (err) {
      console.warn("saveSavedReportsToCloud error:", err);
    }
  }

  let lastPublishedStatusFetchAt = 0;
  async function refreshPublishedStatusFromCloud(force = false) {
    if (typeof isCloudActive !== "function" || !isCloudActive()) return;
    if (!force && Date.now() - lastPublishedStatusFetchAt < 180000) return; // 3分間キャッシュして無駄な読み取りを削減
    lastPublishedStatusFetchAt = Date.now();
    try {
      const m = await fetchPublishedManifest();
      MASTER_STATE.publishedIds = new Set((m.reports || []).map(r => r.id));
      MASTER_STATE.publishedMap = new Map((m.reports || []).map(r => [r.id, r]));
      renderSavedReportsBar();
    } catch (err) {
      lastPublishedStatusFetchAt = 0;
      console.warn("refreshPublishedStatusFromCloud error:", err);
    }
  }

  async function unpublishReportById(reportId, silentConfirm = false) {
    if (!reportId) return false;
    if (typeof CLOUD_STATE === "undefined" || !CLOUD_STATE.db || !CLOUD_STATE.user) {
      alert("公開停止にはFirebaseへのログインが必要です。");
      return false;
    }
    const rep = MASTER_STATE.savedReports.find(r => r.id === reportId) || MASTER_STATE.publishedMap.get(reportId);
    const label = (rep && rep.title) || reportId;
    if (!silentConfirm && !confirm(`「${label}」のスマホ公開を停止しますか？\n（PC側の保存済みレポート自体は消えません）`)) {
      return false;
    }
    try {
      const m = await fetchPublishedManifest();
      const docRef = CLOUD_STATE.db.collection("published").doc(reportId);
      await deletePublishedDocChunks(docRef);
      if (reportId !== "latest") {
        await docRef.delete().catch(() => {});
      }
      const nextReports = (m.reports || []).filter(x => x.id !== reportId);
      const nextDefault = (m.defaultReportId === reportId)
        ? ((nextReports[0] && nextReports[0].id) || "")
        : m.defaultReportId;
      const pubLatestRef = CLOUD_STATE.db.collection("published").doc("latest");
      const updateObj = {
        reportsJson: JSON.stringify(nextReports),
        defaultReportId: nextDefault,
        updatedAt: Date.now()
      };
      if (reportId === "latest") updateObj.chunkCount = 0;
      await pubLatestRef.set(updateObj, { merge: true });
      MASTER_STATE.publishedIds = new Set(nextReports.map(r => r.id));
      MASTER_STATE.publishedMap = new Map(nextReports.map(r => [r.id, r]));
      renderSavedReportsBar();
      return true;
    } catch (err) {
      console.error("unpublishReportById error:", err);
      alert("公開停止に失敗しました: " + (err.message || err));
      return false;
    }
  }

  function openCreateSavedReportModal() {
    const games = getImportedGames();
    if (!games.length) {
      alert("先に「1. インポート」画面でExcelを取り込んでください。");
      return;
    }
    const wsName = getWorkspaceName();
    const curSel = new Set(MASTER_STATE.targetGames);
    const isAllDefault = curSel.size === 0;

    const ov = document.createElement("div");
    ov.id = "createSavedReportOverlay";
    ov.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(15,23,42,0.6);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(2px);";
    ov.innerHTML = `
      <div style="background:#fff;border-radius:16px;padding:22px 24px;width:min(480px,95vw);max-height:88vh;overflow-y:auto;box-shadow:0 24px 60px rgba(15,23,42,0.28);color:#0F172A;" onclick="event.stopPropagation();">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
          <h3 style="margin:0;font-size:17px;font-weight:800;">📁 新しいスカウティングレポートを作成</h3>
          <button type="button" id="crCloseBtn" style="border:none;background:#F1F5F9;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:800;">✕</button>
        </div>
        <div style="margin-bottom:14px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin-bottom:4px;">レポート名</label>
          <input type="text" id="crTitleInput" value="" placeholder="例: ${esc(wsName)} Big Gameのみ / ${esc(wsName)} 去年のみ" style="width:100%;padding:9px 11px;border:1px solid #CBD5E1;border-radius:8px;font-size:13.5px;font-weight:700;">
        </div>
        <div style="margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <label style="font-size:12px;font-weight:700;color:#334155;">対象試合（未選択＝全試合）</label>
            <div style="display:flex;gap:6px;">
              <button type="button" id="crSelectAllBtn" style="font-size:11px;padding:3px 8px;border:1px solid #CBD5E1;border-radius:6px;background:#F8FAFC;cursor:pointer;font-weight:700;">すべて選択</button>
              <button type="button" id="crClearAllBtn" style="font-size:11px;padding:3px 8px;border:1px solid #CBD5E1;border-radius:6px;background:#F8FAFC;cursor:pointer;font-weight:700;">全解除</button>
            </div>
          </div>
          <div id="crGamesList" style="max-height:220px;overflow-y:auto;border:1px solid #E2E8F0;border-radius:10px;padding:8px 10px;background:#F8FAFC;display:flex;flex-direction:column;gap:5px;">
            ${games.map(g => `
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;color:#1E293B;cursor:pointer;padding:3px 4px;border-radius:6px;">
                <input type="checkbox" class="cr-game-cb" value="${esc(g)}" ${(!isAllDefault && curSel.has(g)) ? "checked" : ""} style="width:16px;height:16px;cursor:pointer;">
                <span>${esc(g)}</span>
              </label>
            `).join("")}
          </div>
          <div id="crHintText" style="font-size:11.5px;color:#64748B;margin-top:5px;"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
          <button type="button" id="crCancelBtn" class="sc-btn-ghost" style="padding:8px 14px;">キャンセル</button>
          <button type="button" id="crSaveBtn" class="sc-btn-primary" style="padding:8px 18px;background:#0F172A;">💾 作成して開く</button>
        </div>
      </div>
    `;
    document.body.appendChild(ov);
    const close = () => ov.remove();
    ov.onclick = close;
    document.getElementById("crCloseBtn").onclick = close;
    document.getElementById("crCancelBtn").onclick = close;
    const titleInput = document.getElementById("crTitleInput");
    const cbs = () => Array.from(ov.querySelectorAll(".cr-game-cb"));
    const hintEl = document.getElementById("crHintText");
    function updateHint() {
      const picked = cbs().filter(c => c.checked).map(c => c.value);
      hintEl.textContent = picked.length === 0 || picked.length === games.length
        ? `対象：全試合（${games.length}試合）`
        : `対象：選択した ${picked.length} 試合`;
    }
    cbs().forEach(c => { c.onchange = updateHint; });
    document.getElementById("crSelectAllBtn").onclick = () => { cbs().forEach(c => { c.checked = true; }); updateHint(); };
    document.getElementById("crClearAllBtn").onclick = () => { cbs().forEach(c => { c.checked = false; }); updateHint(); };
    updateHint();
    setTimeout(() => titleInput.focus(), 30);

    document.getElementById("crSaveBtn").onclick = async () => {
      const picked = cbs().filter(c => c.checked).map(c => c.value);
      const savedGames = (picked.length === 0 || picked.length === games.length) ? [] : picked;
      const fallbackName = savedGames.length ? `${wsName}（${savedGames.length}試合）` : `${wsName} 全試合`;
      const title = (titleInput.value || "").trim() || fallbackName;
      const now = Date.now();
      const newRep = {
        id: newReportId(),
        title,
        games: savedGames,
        createdAt: now,
        updatedAt: now
      };
      MASTER_STATE.savedReports.push(newRep);
      MASTER_STATE.activeReportId = newRep.id;
      close();
      applyTargetGamesToViews(newRep.games);
      await saveSavedReportsToCloud();
    };
  }

  function renderSavedReportsBar() {
    const box = document.getElementById("masterSavedReportsBox");
    const editBox = document.getElementById("masterReportEditActions");
    const pubBox = document.getElementById("masterPublishActions");
    if (!box) return;

    const reps = MASTER_STATE.savedReports || [];
    const activeRep = getActiveSavedReport();
    const isAllAdhoc = !activeRep;

    let html = "";
    if (!reps.length) {
      html += `<button type="button" data-srep="__ADHOC__" style="padding:5px 11px;border-radius:999px;font-size:12px;font-weight:700;cursor:pointer;border:1px solid #0F172A;background:#0F172A;color:#fff;">全試合（デフォルト）</button>`;
    } else {
      if (isAllAdhoc) {
        html += `<button type="button" data-srep="__ADHOC__" style="padding:5px 11px;border-radius:999px;font-size:12px;font-weight:700;cursor:pointer;border:1px solid #0F172A;background:#0F172A;color:#fff;">一時選択</button>`;
      }
      reps.forEach(r => {
        const on = activeRep && activeRep.id === r.id;
        const isPub = MASTER_STATE.publishedIds.has(r.id);
        const pubBadge = isPub
          ? `<span style="display:inline-block;margin-left:5px;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:800;background:${on ? "#10B981" : "#ECFDF5"};color:${on ? "#fff" : "#047857"};border:${on ? "none" : "1px solid #A7F3D0"};">📱 公開中</span>`
          : "";
        const cntLabel = Array.isArray(r.games) && r.games.length ? `${r.games.length}試合` : "全試合";
        html += `<button type="button" data-srep="${esc(r.id)}" style="display:inline-flex;align-items:center;padding:5px 11px;border-radius:999px;font-size:12px;font-weight:700;cursor:pointer;border:1px solid ${on ? "#0F172A" : "#CBD5E1"};background:${on ? "#0F172A" : "#fff"};color:${on ? "#fff" : "#1E293B"};">
          <span>${esc(r.title)}</span>
          <span style="margin-left:4px;font-size:10.5px;opacity:0.75;">(${cntLabel})</span>
          ${pubBadge}
        </button>`;
      });
    }
    html += `<button type="button" id="btnAddSavedReport" style="padding:5px 11px;border-radius:999px;font-size:12px;font-weight:700;cursor:pointer;border:1px dashed #94A3B8;background:#F8FAFC;color:#334155;">＋ 新規作成</button>`;
    box.innerHTML = html;

    box.querySelectorAll("button[data-srep]").forEach(btn => {
      btn.onclick = () => {
        const rid = btn.dataset.srep;
        if (rid === "__ADHOC__") {
          MASTER_STATE.activeReportId = null;
          applyTargetGamesToViews([]);
          return;
        }
        const hit = MASTER_STATE.savedReports.find(x => x.id === rid);
        if (!hit) return;
        MASTER_STATE.activeReportId = hit.id;
        applyTargetGamesToViews(hit.games || []);
      };
    });
    const addBtn = document.getElementById("btnAddSavedReport");
    if (addBtn) addBtn.onclick = openCreateSavedReportModal;

    if (editBox) {
      if (activeRep) {
        const dirty = isActiveReportDirty();
        editBox.innerHTML = `
          ${dirty ? `<button type="button" id="btnSaveRepChanges" style="padding:4px 10px;border-radius:7px;border:1px solid #F59E0B;background:#FEF3C7;color:#92400E;font-size:11.5px;font-weight:800;cursor:pointer;">💾 試合変更を保存</button>` : ""}
          <button type="button" id="btnRenameRep" style="padding:4px 9px;border-radius:7px;border:1px solid #CBD5E1;background:#fff;color:#475569;font-size:11.5px;font-weight:700;cursor:pointer;">✏️ 名前変更</button>
          <button type="button" id="btnDeleteRep" style="padding:4px 9px;border-radius:7px;border:1px solid #FECDD3;background:#FFF1F2;color:#BE123C;font-size:11.5px;font-weight:700;cursor:pointer;">🗑 削除</button>
        `;
        const saveChgBtn = document.getElementById("btnSaveRepChanges");
        if (saveChgBtn) {
          saveChgBtn.onclick = async () => {
            const allGames = getImportedGames();
            const picked = [...MASTER_STATE.targetGames];
            activeRep.games = (picked.length === 0 || picked.length === allGames.length) ? [] : picked;
            activeRep.updatedAt = Date.now();
            await saveSavedReportsToCloud();
            renderSavedReportsBar();
          };
        }
        document.getElementById("btnRenameRep").onclick = async () => {
          const nextName = prompt("新しいレポート名を入力してください:", activeRep.title);
          if (!nextName || !nextName.trim()) return;
          activeRep.title = nextName.trim();
          activeRep.updatedAt = Date.now();
          await saveSavedReportsToCloud();
          renderSavedReportsBar();
        };
        document.getElementById("btnDeleteRep").onclick = async () => {
          const isPub = MASTER_STATE.publishedIds.has(activeRep.id);
          const msg = isPub
            ? `レポート「${activeRep.title}」を削除しますか？\n※スマホ版で公開中のデータも同時に公開停止されます。`
            : `レポート「${activeRep.title}」を削除しますか？`;
          if (!confirm(msg)) return;
          if (isPub) await unpublishReportById(activeRep.id, true);
          MASTER_STATE.savedReports = MASTER_STATE.savedReports.filter(x => x.id !== activeRep.id);
          MASTER_STATE.activeReportId = MASTER_STATE.savedReports[0] ? MASTER_STATE.savedReports[0].id : null;
          await saveSavedReportsToCloud();
          applyTargetGamesToViews(MASTER_STATE.activeReportId ? (MASTER_STATE.savedReports[0].games || []) : []);
        };
      } else {
        editBox.innerHTML = "";
      }
    }

    if (pubBox) {
      const isCurPub = !!(activeRep && MASTER_STATE.publishedIds.has(activeRep.id));
      pubBox.innerHTML = `
        <button type="button" class="master-publish-btn" id="btnMasterPublish" onclick="openMobilePublishModal()">${isCurPub ? "📱 スマホ版を更新" : "📱 このレポートをスマホへ配信"}</button>
        ${isCurPub ? `<button type="button" id="btnMasterUnpublish" style="padding:7px 12px;border-radius:8px;border:1px solid #FECDD3;background:#FFF1F2;color:#BE123C;font-size:12px;font-weight:800;cursor:pointer;">🔕 公開停止</button>` : ""}
      `;
      const unpubBtn = document.getElementById("btnMasterUnpublish");
      if (unpubBtn && activeRep) {
        unpubBtn.onclick = () => unpublishReportById(activeRep.id, false);
      }
    }

    const urlLink = document.getElementById("masterMobileUrlLink");
    const urlOpen = document.getElementById("btnOpenMobileUrlBar");
    const urlCopy = document.getElementById("btnCopyMobileUrlBar");
    if (urlLink) {
      const viewerUrl = new URL("viewer/livereport.html", location.href).href;
      urlLink.textContent = viewerUrl;
      urlLink.href = viewerUrl;
      if (urlOpen) urlOpen.href = viewerUrl;
      if (urlCopy) {
        urlCopy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(viewerUrl);
            urlCopy.textContent = "✅ コピー済";
            setTimeout(() => { urlCopy.textContent = "📋 コピー"; }, 1800);
          } catch (_) {
            prompt("スマホ版URL（コピーしてください）:", viewerUrl);
          }
        };
      }
    }
  }

  /* ==================== 2. MASTER SUB-TAB SWITCHING (1:1 IFRAME EMBED) ==================== */
  const PANEL_IDS = {
    dashboard: "masterPanelDashboard",
    tendency:  "masterPanelTendency",
    passzone:  "masterPanelPassZone",
    diagram:   "masterPanelDiagram",
    member:    "masterPanelMember",
    cadence:   "masterPanelCadence"
  };

  function renderEmbeddedTab(tabKey, forceReload = false) {
    const panelId = PANEL_IDS[tabKey];
    const url = TAB_URLS[tabKey];
    const panel = document.getElementById(panelId);
    if (!panel || !url) return;

    if (!isReportViewVisible()) {
      MASTER_STATE.needsReloadOnShow = true;
      return;
    }

    // If SheetJS is still loading and plays exist, wait briefly before loading iframe
    if (typeof XLSX === "undefined" && getTargetPlays().length > 0 && (tabKey === "passzone" || tabKey === "tendency")) {
      panel.innerHTML = '<div style="padding:36px;text-align:center;color:#64748B;font-size:13px;background:#fff;border:1px solid #E2E8F0;border-radius:14px;">⏳ Excel解析エンジンを準備中です...</div>';
      setTimeout(() => {
        if (MASTER_STATE.activeTab === tabKey) renderEmbeddedTab(tabKey, true);
      }, 250);
      return;
    }

    // Prepare payload before loading iframe
    buildUnifiedPayload();

    const existing = panel.querySelector("iframe");
    if (existing && !forceReload && !MASTER_STATE.needsReloadOnShow && existing.dataset.sig === MASTER_STATE.cachedBridgeSig) {
      return;
    }
    MASTER_STATE.needsReloadOnShow = false;
    const bust = Date.now();
    const sep = url.includes("?") ? "&" : "?";
    const useAutoHeight = tabKey !== "diagram";
    const frameStyle = useAutoHeight
      ? "width:100%;height:760px;min-height:640px;border:none;display:block;background:#FFFFFF;"
      : "width:100%;height:calc(100vh - 180px);min-height:700px;border:none;display:block;background:#F8FAFC;";
    panel.innerHTML = `
      <div style="background:#fff;border:1px solid #E2E8F0;border-radius:14px;overflow:hidden;box-shadow:0 2px 10px rgba(15,23,42,0.05);">
        <iframe class="master-embed-frame" data-auto-height="${useAutoHeight ? "1" : "0"}" src="${url}${sep}_t=${bust}" data-sig="${esc(MASTER_STATE.cachedBridgeSig)}" style="${frameStyle}"></iframe>
      </div>
    `;
  }

  window.switchMasterTab = function (tabName) {
    MASTER_STATE.activeTab = tabName || "dashboard";
    document.querySelectorAll(".master-tab-btn").forEach(b => {
      b.classList.toggle("active", b.dataset.mtab === MASTER_STATE.activeTab);
    });
    Object.entries(PANEL_IDS).forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el) el.style.display = (k === MASTER_STATE.activeTab) ? "block" : "none";
    });
    renderTargetGamesBar();
    renderSavedReportsBar();
    if (MASTER_STATE.activeTab !== "dashboard") {
      renderEmbeddedTab(MASTER_STATE.activeTab, false);
    }
  };

  /* ==================== 3. MEMBER / CADENCE PDF IMPORT & CLOUD SYNC ==================== */
  function updateExtraPdfStatusUI() {
    const panel = document.getElementById("extraPdfStatusPanel");
    const dot = document.getElementById("extraPdfColorDot");
    const sum = document.getElementById("extraPdfSummary");
    const det = document.getElementById("extraPdfDetail");
    if (!panel) return;
    const ex = MASTER_STATE.extra;
    if (!ex || (!ex.memberList && !ex.cadence)) {
      panel.style.display = "none";
      return;
    }
    const ml = ex.memberList || {};
    const offCnt = Array.isArray(ml.offRows) ? ml.offRows.reduce((s, r) => s + (Array.isArray(r) ? r.length : 0), 0) : 0;
    const fourthCnt = (Array.isArray(ml.fgMembers) ? ml.fgMembers.length : 0) + (Array.isArray(ml.pcMembers) ? ml.pcMembers.length : 0);
    const cadCnt = Array.isArray(ex.cadencePages) ? ex.cadencePages.length : (ex.cadence ? 1 : 0);
    if (dot) dot.style.background = ml.numColor || "#0432FF";
    if (sum) sum.textContent = `✅ Member List / Cadence 読込済${ex.teamName ? `（${ex.teamName}）` : ""}`;
    let tsLabel = "";
    const tsVal = ex.updatedAt || null;
    const byVal = String(ex.updatedBy || "").trim();
    if (tsVal && Number.isFinite(Number(tsVal))) {
      const d = new Date(Number(tsVal));
      if (!isNaN(d.getTime())) {
        const pad = n => String(n).padStart(2, "0");
        tsLabel = ` ／ 🕒 最終更新: ${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}${byVal ? `（${byVal}）` : ""}`;
      }
    }
    if (det) det.textContent = `OFFメンバー: ${offCnt}名 ／ 4th Down: ${fourthCnt}名 ／ Cadence: ${cadCnt}ページ${tsLabel}`;
    panel.style.display = "block";
    if (typeof window.syncScriptCadenceButtons === "function") window.syncScriptCadenceButtons();
  }

  async function saveExtraToCloud(extraObj) {
    const curWs = (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId) ? CLOUD_STATE.wsId : "default";
    const now = Date.now();
    const by = (typeof getCloudUserDisplayName === "function" && typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.user)
      ? getCloudUserDisplayName(CLOUD_STATE.user)
      : "";
    if (extraObj) {
      extraObj.updatedAt = now;
      if (by) extraObj.updatedBy = by;
    }
    try {
      const k = getLocalExtraStorageKey(curWs);
      if (extraObj) localStorage.setItem(k, JSON.stringify(extraObj));
      else localStorage.removeItem(k);
    } catch (_) {}
    updateExtraPdfStatusUI();
    if (typeof isCloudActive !== "function" || !isCloudActive()) return;
    const wsId = CLOUD_STATE.wsId;
    const wsRef = CLOUD_STATE.db.collection("workspaces").doc(wsId);
    if (typeof beginCloudSync === "function") beginCloudSync("⏳ Member/Cadence保存中...");
    try {
      if (typeof deleteChunksByPrefix === "function") await deleteChunksByPrefix(wsRef, "extra_");
      if (!extraObj) {
        await wsRef.set({ extraMeta: null, updatedAt: now }, { merge: true });
      } else {
        const jsonStr = JSON.stringify(extraObj);
        const chunkCount = await writeChunkedString(wsRef, "extra", jsonStr);
        await wsRef.set({
          extraMeta: { chunkCount, storedBytes: new Blob([jsonStr]).size, updatedAt: now, updatedBy: by },
          updatedAt: now
        }, { merge: true });
      }
      if (typeof endCloudSync === "function") endCloudSync(false);
    } catch (err) {
      console.error("saveExtraToCloud error:", err);
      if (typeof endCloudSync === "function") endCloudSync(true);
    }
  }

  async function loadExtraFromCloudForCurrentWs() {
    const curWs = (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId) ? CLOUD_STATE.wsId : "default";
    if (MASTER_STATE.loadedWsId && MASTER_STATE.loadedWsId !== curWs) {
      MASTER_STATE.targetGames.clear();
      MASTER_STATE.extra = null;
      MASTER_STATE.savedReports = [];
      MASTER_STATE.activeReportId = null;
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
      renderSavedReportsBar();
    }
    if (typeof isCloudActive !== "function" || !isCloudActive()) {
      try {
        const raw = localStorage.getItem(getLocalExtraStorageKey(curWs)) || localStorage.getItem("scout_master_extra_local");
        MASTER_STATE.extra = raw ? JSON.parse(raw) : null;
      } catch (_) { MASTER_STATE.extra = null; }
      try {
        const rRaw = localStorage.getItem(getLocalReportsStorageKey(curWs));
        MASTER_STATE.savedReports = rRaw ? JSON.parse(rRaw) : [];
      } catch (_) { MASTER_STATE.savedReports = []; }
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
      renderSavedReportsBar();
      return;
    }
    const wsId = CLOUD_STATE.wsId;
    if (!wsId) return;
    MASTER_STATE.loadedWsId = wsId;
    try {
      const wsRef = CLOUD_STATE.db.collection("workspaces").doc(wsId);
      const snap = await wsRef.get();
      const meta = snap.exists ? (snap.data() || {}) : {};
      if (meta.extraMeta && meta.extraMeta.chunkCount > 0) {
        const jsonStr = await readChunkedString(wsRef, "extra", meta.extraMeta.chunkCount);
        MASTER_STATE.extra = JSON.parse(jsonStr);
        if (MASTER_STATE.extra && !MASTER_STATE.extra.updatedAt && meta.extraMeta.updatedAt) {
          MASTER_STATE.extra.updatedAt = meta.extraMeta.updatedAt;
        }
        if (MASTER_STATE.extra && !MASTER_STATE.extra.updatedBy && meta.extraMeta.updatedBy) {
          MASTER_STATE.extra.updatedBy = meta.extraMeta.updatedBy;
        }
      } else {
        MASTER_STATE.extra = null;
      }
      if (Array.isArray(meta.savedReports)) {
        MASTER_STATE.savedReports = meta.savedReports.filter(r => r && r.id);
      } else {
        try {
          const rRaw = localStorage.getItem(getLocalReportsStorageKey(wsId));
          MASTER_STATE.savedReports = rRaw ? JSON.parse(rRaw) : [];
        } catch (_) { MASTER_STATE.savedReports = []; }
      }
      if (MASTER_STATE.activeReportId && !MASTER_STATE.savedReports.some(r => r.id === MASTER_STATE.activeReportId)) {
        MASTER_STATE.activeReportId = null;
      }
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
      renderTargetGamesBar();
      renderSavedReportsBar();
      refreshPublishedStatusFromCloud();
      if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
    } catch (err) {
      console.warn("loadExtraFromCloud error:", err);
    }
  }

  async function handleExtraPdfFile(file) {
    if (!file) return;
    if (!window.TBScoutingExtra || typeof window.TBScoutingExtra.importFromPdfFile !== "function") {
      alert("PDF解析モジュールを読み込み中です。数秒後に再度お試しください。");
      return;
    }
    const dz = document.getElementById("extraPdfDropZone");
    const origTitle = dz ? dz.querySelector(".drop-title")?.textContent : "";
    if (dz && dz.querySelector(".drop-title")) dz.querySelector(".drop-title").textContent = "⏳ PDFを解析中（文字色・メンバー・Cadence抽出）...";
    try {
      await window.TBScoutingExtra.importFromPdfFile(file, (cur, tot) => {
        if (dz && dz.querySelector(".drop-title")) {
          dz.querySelector(".drop-title").textContent = `⏳ PDFを解析中 (${cur} / ${tot} ページ)...`;
        }
      });
      const latest = window.TBScoutingExtra.getExtraData();
      MASTER_STATE.extra = {
        teamName: latest.teamName || getWorkspaceName(),
        memberList: latest.memberList || null,
        cadence: latest.cadence || null,
        cadencePages: Array.isArray(latest.cadencePages) ? latest.cadencePages : []
      };
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
      await saveExtraToCloud(MASTER_STATE.extra);
      if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
      alert("Member List / Cadence の取り込みが完了しました！\n（2. スカウティングレポートの「Member List」「Cadence」タブで確認できます）");
    } catch (err) {
      console.error("Extra PDF import error:", err);
      alert("PDFの解析に失敗しました: " + (err.message || err));
    } finally {
      if (dz && dz.querySelector(".drop-title") && origTitle) dz.querySelector(".drop-title").textContent = origTitle;
    }
  }

  /* ==================== 4. AES-GCM ENCRYPTION & FIREBASE PUBLISH ==================== */
  async function encryptPayload(obj, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const iterations = 100000;
    const mat = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      mat, { name: "AES-GCM", length: 256 }, false, ["encrypt"]
    );
    const plain = new TextEncoder().encode(JSON.stringify(obj));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
    return { version: 2, enc: true, salt: toB64(salt), iv: toB64(iv), iterations, ciphertext: toB64(ct) };
  }

  function formatShortDate(ts) {
    if (!ts) return "";
    try {
      const d = new Date(ts);
      if (isNaN(d.getTime())) return "";
      return d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    } catch (_) { return ""; }
  }

  async function fetchPublishedManifest() {
    const pubRef = CLOUD_STATE.db.collection("published").doc("latest");
    const snap = await pubRef.get();
    if (!snap.exists) return { reports: [], defaultReportId: "" };
    const data = snap.data() || {};
    let reports = [];
    if (data.reportsJson) {
      try {
        const parsed = JSON.parse(data.reportsJson);
        if (Array.isArray(parsed)) reports = parsed.filter(r => r && r.id);
      } catch (_) {}
    } else if (Number(data.chunkCount) > 0) {
      reports = [{
        id: "latest",
        title: String(data.teamName || "スカウティングレポート"),
        chunkCount: Number(data.chunkCount) || 0,
        playCount: Number(data.playCount) || 0,
        drawingCount: Number(data.drawingCount) || 0,
        games: Array.isArray(data.games) ? data.games : [],
        updatedAt: Number(data.updatedAt) || Date.now(),
        publishedAt: String(data.publishedAt || "")
      }];
    }
    const defaultReportId = String(data.defaultReportId || (reports[0] && reports[0].id) || "");
    return { reports, defaultReportId };
  }

  async function deletePublishedDocChunks(docRef) {
    const oldChunks = await docRef.collection("chunks").get();
    if (oldChunks.docs.length) {
      for (let bi = 0; bi < oldChunks.docs.length; bi += 400) {
        const batch = CLOUD_STATE.db.batch();
        oldChunks.docs.slice(bi, bi + 400).forEach(d => batch.delete(d.ref));
        await batch.commit();
      }
    }
  }

  window.openMobilePublishModal = function () {
    const plays = getTargetPlays();
    if (!plays.length) {
      alert("配信するExcelデータがありません。先に1.インポート画面でExcelを取り込んでください。");
      return;
    }
    if (typeof CLOUD_STATE === "undefined" || !CLOUD_STATE.db || !CLOUD_STATE.user) {
      alert("スマホ配信にはFirebaseへのログインが必要です。");
      return;
    }

    const activeRep = getActiveSavedReport();
    const isUpdating = !!(activeRep && MASTER_STATE.publishedIds.has(activeRep.id));
    const drawings = getTargetDrawings();
    const games = [...new Set(plays.map(p => p.game).filter(Boolean))].sort();
    const wsName = getWorkspaceName();
    const defaultTitle = activeRep
      ? activeRep.title
      : (MASTER_STATE.targetGames.size > 0 ? `${wsName}（${games.length}試合）` : `${wsName} 全試合`);
    let savedPw = "";
    try { savedPw = localStorage.getItem(PASS_REMEMBER_KEY) || ""; } catch (_) {}

    const ov = document.createElement("div");
    ov.id = "mobilePublishOverlay";
    ov.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(2px);";
    ov.innerHTML = `
      <div style="background:#fff;border-radius:16px;padding:22px 24px;width:min(480px,95vw);max-height:90vh;overflow-y:auto;box-shadow:0 24px 60px rgba(15,23,42,0.3);color:#0F172A;" onclick="event.stopPropagation();">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <h3 style="margin:0;font-size:17px;font-weight:800;">${isUpdating ? "📱 スマホ版の公開データを更新" : "📱 このレポートをスマホへ配信"}</h3>
          <button type="button" id="pubCloseBtn" style="border:none;background:#F1F5F9;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:800;">✕</button>
        </div>
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:11px 13px;font-size:12.5px;line-height:1.6;margin-bottom:14px;">
          <div><strong>配信チーム名:</strong> ${esc(wsName)}</div>
          <div><strong>対象試合 (${games.length}試合):</strong> ${esc(games.join(" / "))}</div>
          <div><strong>データ内訳:</strong> ${plays.length}スナップ ／ Draw作図 ${drawings.length}枚 ／ Member・Cadence ${MASTER_STATE.extra ? "あり" : "なし"}</div>
        </div>
        <div style="margin-bottom:12px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin-bottom:4px;">レポート名（スマホ側の切替メニューに表示）</label>
          <input type="text" id="pubTeamTitle" value="${esc(defaultTitle)}" placeholder="例: ${esc(wsName)} Big Gameのみ" style="width:100%;padding:9px 11px;border:1px solid #CBD5E1;border-radius:8px;font-size:13.5px;font-weight:700;">
        </div>
        <div style="margin-bottom:10px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin-bottom:4px;">選手用 合言葉パスワード（6文字以上・暗号化保護）</label>
          <input type="password" id="pubPassInput" value="${esc(savedPw)}" placeholder="選手に共有する合言葉を入力" style="width:100%;padding:9px 11px;border:1px solid #CBD5E1;border-radius:8px;font-size:14px;">
          <label style="display:inline-flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;color:#475569;cursor:pointer;">
            <input type="checkbox" id="pubRememberPw" ${savedPw ? "checked" : ""}> このPCにパスワードを記憶（同じ合言葉ならスマホ切替時も入力不要）
          </label>
        </div>
        <div id="pubErrMsg" style="display:none;color:#DC2626;font-size:12px;font-weight:700;margin-bottom:10px;"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
          <button type="button" id="pubCancelBtn" class="sc-btn-ghost" style="padding:8px 14px;">キャンセル</button>
          <button type="button" id="pubRunBtn" class="sc-btn-primary" style="padding:8px 18px;background:#059669;">${isUpdating ? "🔄 今すぐスマホ版を更新" : "🚀 今すぐスマホへ配信"}</button>
        </div>
      </div>
    `;
    document.body.appendChild(ov);
    const close = () => ov.remove();
    ov.onclick = close;
    document.getElementById("pubCloseBtn").onclick = close;
    document.getElementById("pubCancelBtn").onclick = close;

    const titleInp = document.getElementById("pubTeamTitle");

    document.getElementById("pubRunBtn").onclick = async () => {
      const title = (titleInp.value || "").trim() || defaultTitle;
      const pw = (document.getElementById("pubPassInput").value || "").trim();
      const rem = document.getElementById("pubRememberPw").checked;
      const errEl = document.getElementById("pubErrMsg");
      const btn = document.getElementById("pubRunBtn");

      if (pw.length < 6) {
        errEl.textContent = "パスワードは6文字以上で入力してください。";
        errEl.style.display = "block";
        return;
      }
      errEl.style.display = "none";
      btn.disabled = true;
      btn.textContent = "⏳ 暗号化＆配信中...";

      try {
        if (rem) { try { localStorage.setItem(PASS_REMEMBER_KEY, pw); } catch (_) {} }
        else { try { localStorage.removeItem(PASS_REMEMBER_KEY); } catch (_) {} }

        if (typeof XLSX === "undefined") {
          for (let w = 0; w < 20 && typeof XLSX === "undefined"; w++) {
            await new Promise(r => setTimeout(r, 150));
          }
          if (typeof XLSX === "undefined") throw new Error("Excel出力エンジンの読み込みが完了していません。ページを再読み込みしてお試しください。");
        }

        const now = Date.now();
        const allGames = getImportedGames();
        const pickedGames = [...MASTER_STATE.targetGames];
        const savedGames = (pickedGames.length === 0 || pickedGames.length === allGames.length) ? [] : pickedGames;

        // 保存済みレポートが未選択なら自動で保存済みレポートにも登録（選択中なら最新タイトル・試合で更新）
        let targetRep = activeRep;
        if (!targetRep) {
          targetRep = {
            id: newReportId(),
            title,
            games: savedGames,
            createdAt: now,
            updatedAt: now
          };
          MASTER_STATE.savedReports.push(targetRep);
          MASTER_STATE.activeReportId = targetRep.id;
        } else {
          targetRep.title = title;
          targetRep.games = savedGames;
          targetRep.updatedAt = now;
        }
        await saveSavedReportsToCloud();

        let currentManifest = { reports: [], defaultReportId: "" };
        try { currentManifest = await fetchPublishedManifest(); } catch (_) {}

        const reportId = targetRep.id;
        invalidateBridgeCache();
        const payload = buildUnifiedPayload(title);
        const encrypted = await encryptPayload(payload, pw);
        const encStr = JSON.stringify(encrypted);
        const chunks = [];
        for (let i = 0; i < encStr.length; i += MASTER_CHUNK_SIZE) {
          chunks.push(encStr.slice(i, i + MASTER_CHUNK_SIZE));
        }

        const targetDocRef = CLOUD_STATE.db.collection("published").doc(reportId);
        await deletePublishedDocChunks(targetDocRef);
        await Promise.all(chunks.map((c, i) => targetDocRef.collection("chunks").doc(`c_${i}`).set({ data: c })));

        const entryMeta = {
          id: reportId,
          title: title,
          chunkCount: chunks.length,
          playCount: plays.length,
          drawingCount: drawings.length,
          games: games,
          hasExtra: !!MASTER_STATE.extra,
          updatedAt: now,
          publishedAt: payload.exportedAt
        };
        await targetDocRef.set(entryMeta);

        const nextReports = [entryMeta, ...(currentManifest.reports || []).filter(r => r.id !== reportId)];
        const pubLatestRef = CLOUD_STATE.db.collection("published").doc("latest");
        await pubLatestRef.set({
          reportsJson: JSON.stringify(nextReports),
          defaultReportId: reportId,
          updatedAt: now
        }, { merge: true });

        MASTER_STATE.publishedIds = new Set(nextReports.map(r => r.id));
        MASTER_STATE.publishedMap = new Map(nextReports.map(r => [r.id, r]));
        renderSavedReportsBar();

        const viewerUrl = new URL("viewer/livereport.html", location.href).href;
        close();
        if (confirm(`✅ スマホ版への配信が完了しました！\n「${title}」（${plays.length}スナップ・図面${drawings.length}枚 / スマホ公開中 全${nextReports.length}件）\n\nスマホ版URL:\n${viewerUrl}\n\n「OK」を押すとスマホ版URLをクリップボードにコピーします。`)) {
          try { await navigator.clipboard.writeText(viewerUrl); } catch (_) {}
        }
      } catch (err) {
        console.error("Mobile publish error:", err);
        errEl.textContent = "配信エラー: " + (err.message || err);
        errEl.style.display = "block";
        btn.disabled = false;
        btn.textContent = isUpdating ? "🔄 今すぐスマホ版を更新" : "🚀 今すぐスマホへ配信";
      }
    };
  };

  /* ==================== 5. INITIALIZATION & HOOKS ==================== */
  function bindMasterEvents() {
    const dz = document.getElementById("extraPdfDropZone");
    const inp = document.getElementById("extraPdfInput");
    const clearBtn = document.getElementById("btnClearExtraPdf");

    if (dz && inp) {
      dz.onclick = () => inp.click();
      inp.onchange = e => {
        if (e.target.files && e.target.files[0]) handleExtraPdfFile(e.target.files[0]);
        inp.value = "";
      };
      ["dragenter", "dragover"].forEach(evt => {
        dz.addEventListener(evt, e => { e.preventDefault(); dz.classList.add("dragover"); });
      });
      ["dragleave", "drop"].forEach(evt => {
        dz.addEventListener(evt, e => { e.preventDefault(); dz.classList.remove("dragover"); });
      });
      dz.addEventListener("drop", e => {
        if (e.dataTransfer.files && e.dataTransfer.files[0]) handleExtraPdfFile(e.dataTransfer.files[0]);
      });
    }
    if (clearBtn) {
      clearBtn.onclick = async () => {
        if (!confirm("取り込んだ Member List / Cadence データをクリアしますか？")) return;
        MASTER_STATE.extra = null;
        invalidateBridgeCache();
        if (window.TBScoutingExtra && window.TBScoutingExtra.resetExtraData) window.TBScoutingExtra.resetExtraData();
        updateExtraPdfStatusUI();
        await saveExtraToCloud(null);
        if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
      };
    }

    if (typeof window.setupDataset === "function" && !window.__masterHookedSetup) {
      window.__masterHookedSetup = true;
      const origSetup = window.setupDataset;
      window.setupDataset = function (...args) {
        const res = origSetup.apply(this, args);
        invalidateBridgeCache();
        renderTargetGamesBar();
        renderSavedReportsBar();
        if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
        return res;
      };
    }
    if (typeof window.setDrawingStoreList === "function" && !window.__masterHookedDraw) {
      window.__masterHookedDraw = true;
      const origSetDraw = window.setDrawingStoreList;
      window.setDrawingStoreList = function (...args) {
        const res = origSetDraw.apply(this, args);
        invalidateBridgeCache();
        if (MASTER_STATE.activeTab === "diagram") renderEmbeddedTab("diagram", true);
        return res;
      };
    }

    if (typeof window.showView === "function" && !window.__masterHookedShowView) {
      window.__masterHookedShowView = true;
      const origShowView = window.showView;
      window.showView = function (viewName, ...rest) {
        const res = origShowView.call(this, viewName, ...rest);
        if (viewName === "report") {
          renderTargetGamesBar();
          renderSavedReportsBar();
          refreshPublishedStatusFromCloud();
          if (MASTER_STATE.activeTab !== "dashboard") {
            renderEmbeddedTab(MASTER_STATE.activeTab, false);
          }
        }
        return res;
      };
    }

    if (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId && CLOUD_STATE.user) {
      loadExtraFromCloudForCurrentWs();
    } else {
      loadExtraFromCloudForCurrentWs();
    }

    setInterval(() => {
      if (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId && CLOUD_STATE.wsId !== MASTER_STATE.loadedWsId && CLOUD_STATE.user) {
        loadExtraFromCloudForCurrentWs();
      }
    }, 1200);

    renderTargetGamesBar();
    renderSavedReportsBar();
  }

  /* ==================== 6. MEMBER LIST & CADENCE ON-SITE EDITOR ==================== */
  window.getRegisteredCadenceTitle = function () {
    const ex = MASTER_STATE.extra;
    if (!ex) return "";
    if (Array.isArray(ex.cadencePages) && ex.cadencePages.length) {
      for (const pg of ex.cadencePages) {
        const h = String((pg && pg.headline) || "").replace(/\{(?:blue|red|orange):([\s\S]*?)\}/g, "$1").trim();
        if (h) return h;
      }
    }
    if (ex.cadence && ex.cadence.headline) {
      return String(ex.cadence.headline).replace(/\{(?:blue|red|orange):([\s\S]*?)\}/g, "$1").trim();
    }
    return "";
  };

  function compressImageFileToDataUrl(file, maxW = 960, quality = 0.78) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("画像読込に失敗しました"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("画像デコードに失敗しました"));
        img.onload = () => {
          const sc = img.width > maxW ? (maxW / img.width) : 1;
          const cw = Math.max(1, Math.round(img.width * sc));
          const ch = Math.max(1, Math.round(img.height * sc));
          const canvas = document.createElement("canvas");
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          resolve(canvas.toDataURL("image/jpeg", quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  window.openExtraEditorModal = function (initialTab = "member") {
    const existing = document.getElementById("extraEditorOverlay");
    if (existing) existing.remove();

    const cur = MASTER_STATE.extra ? JSON.parse(JSON.stringify(MASTER_STATE.extra)) : {};
    const wsName = getWorkspaceName();
    const ml = cur.memberList || {};
    const draft = {
      teamName: String(cur.teamName || (wsName && wsName !== "今週の対戦相手" ? wsName : "")).trim(),
      numColor: String(ml.numColor || "#0432FF"),
      offRows: [0, 1, 2].map(gi => Array.isArray(ml.offRows && ml.offRows[gi]) ? ml.offRows[gi].map(m => ({
        pos: m.pos || "", num: m.num || "", name: m.name || "", note: m.note || "", meta: m.meta || "", alert: !!m.alert
      })) : []),
      fgMembers: Array.isArray(ml.fgMembers) ? ml.fgMembers.map(m => ({
        pos: m.pos || "", num: m.num || "", name: m.name || "", note: m.note || "", meta: m.meta || "", alert: !!m.alert
      })) : [],
      pcMembers: Array.isArray(ml.pcMembers) ? ml.pcMembers.map(m => ({
        pos: m.pos || "", num: m.num || "", name: m.name || "", note: m.note || "", meta: m.meta || "", alert: !!m.alert
      })) : [],
      cadencePages: (Array.isArray(cur.cadencePages) && cur.cadencePages.length)
        ? cur.cadencePages.map(p => ({
            pageTitle: p.pageTitle || "Cadence",
            headline: p.headline || "",
            items: Array.isArray(p.items) ? p.items.map(it => ({ heading: it.heading || "", body: it.body || "" })) : [],
            image: p.image || ""
          }))
        : (cur.cadence && (cur.cadence.headline || (Array.isArray(cur.cadence.items) && cur.cadence.items.length) || cur.cadence.image)
            ? [{
                pageTitle: cur.cadence.pageTitle || "Cadence",
                headline: cur.cadence.headline || "",
                items: Array.isArray(cur.cadence.items) ? cur.cadence.items.map(it => ({ heading: it.heading || "", body: it.body || "" })) : [],
                image: cur.cadence.image || ""
              }]
            : [{ pageTitle: "Cadence", headline: "", items: [{ heading: "■通常", body: "" }], image: "" }])
    };

    let activeTab = initialTab === "cadence" ? "cadence" : "member";

    const ov = document.createElement("div");
    ov.id = "extraEditorOverlay";
    ov.style.cssText = "position:fixed;inset:0;z-index:10060;background:rgba(15,23,42,0.62);display:flex;align-items:center;justify-content:center;padding:14px;backdrop-filter:blur(2px);";
    ov.innerHTML = `
      <div style="background:#fff;border-radius:16px;width:min(920px,96vw);max-height:90vh;display:flex;flex-direction:column;box-shadow:0 24px 64px rgba(15,23,42,0.32);color:#0F172A;overflow:hidden;" onclick="event.stopPropagation();">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 18px;border-bottom:1px solid #E2E8F0;background:#F8FAFC;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h3 style="margin:0;font-size:16px;font-weight:800;">✏️ Member List / Cadence 作成・編集</h3>
            <div style="display:inline-flex;gap:4px;background:#E2E8F0;padding:3px;border-radius:8px;">
              <button type="button" id="exEdTabMember" style="border:none;border-radius:6px;padding:5px 12px;font-size:12px;font-weight:800;cursor:pointer;">👥 Member List</button>
              <button type="button" id="exEdTabCadence" style="border:none;border-radius:6px;padding:5px 12px;font-size:12px;font-weight:800;cursor:pointer;">📣 Cadence</button>
            </div>
          </div>
          <button type="button" id="exEdCloseBtn" style="border:none;background:#E2E8F0;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:800;">✕</button>
        </div>
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:10px 18px;border-bottom:1px solid #E2E8F0;background:#FFFFFF;font-size:12px;">
          <label style="display:inline-flex;align-items:center;gap:6px;font-weight:700;color:#334155;">チーム名:
            <input type="text" id="exEdTeamName" value="${esc(draft.teamName)}" placeholder="例: 早稲田" style="width:140px;padding:4px 8px;border:1px solid #CBD5E1;border-radius:6px;font-size:12.5px;font-weight:700;">
          </label>
          <label style="display:inline-flex;align-items:center;gap:6px;font-weight:700;color:#334155;">背番号カラー:
            <input type="color" id="exEdNumColor" value="${esc(draft.numColor)}" style="width:32px;height:26px;border:1px solid #CBD5E1;border-radius:6px;padding:1px;cursor:pointer;">
          </label>
          <div style="display:inline-flex;gap:4px;align-items:center;">
            ${["#0432FF", "#AD181F", "#0F172A", "#059669", "#EA580C", "#7C3AED"].map(c =>
              `<button type="button" class="ex-color-chip" data-col="${c}" style="width:20px;height:20px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px #cbd5e1;background:${c};cursor:pointer;"></button>`
            ).join("")}
          </div>
        </div>
        <div id="exEdBody" style="flex:1;overflow-y:auto;padding:16px 18px;background:#F8FAFC;"></div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 18px;border-top:1px solid #E2E8F0;background:#FFFFFF;flex-wrap:wrap;">
          <span style="font-size:11.5px;color:#64748B;">保存するとレポート・スマホ配信・スクリプトのCadence表示に即反映されます</span>
          <div style="display:flex;gap:8px;">
            <button type="button" id="exEdCancelBtn" class="sc-btn-ghost" style="padding:7px 14px;">キャンセル</button>
            <button type="button" id="exEdSaveBtn" class="sc-btn-primary" style="padding:7px 18px;background:#2563EB;">💾 保存して反映</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(ov);
    const close = () => ov.remove();
    ov.onclick = close;
    ov.querySelector("#exEdCloseBtn").onclick = close;
    ov.querySelector("#exEdCancelBtn").onclick = close;

    const teamInp = ov.querySelector("#exEdTeamName");
    const colorInp = ov.querySelector("#exEdNumColor");
    teamInp.oninput = () => { draft.teamName = teamInp.value.trim(); };
    colorInp.oninput = () => { draft.numColor = colorInp.value; };
    ov.querySelectorAll(".ex-color-chip").forEach(btn => {
      btn.onclick = () => {
        draft.numColor = btn.dataset.col;
        colorInp.value = btn.dataset.col;
      };
    });

    const bodyEl = ov.querySelector("#exEdBody");
    const tabMemBtn = ov.querySelector("#exEdTabMember");
    const tabCadBtn = ov.querySelector("#exEdTabCadence");

    function syncTabButtons() {
      tabMemBtn.style.background = activeTab === "member" ? "#FFFFFF" : "transparent";
      tabMemBtn.style.color = activeTab === "member" ? "#1D4ED8" : "#475569";
      tabCadBtn.style.background = activeTab === "cadence" ? "#FFFFFF" : "transparent";
      tabCadBtn.style.color = activeTab === "cadence" ? "#1D4ED8" : "#475569";
    }

    function renderMemberRowHtml(listKey, idx, m) {
      return `
        <div class="ex-m-row" data-list="${listKey}" data-idx="${idx}" style="display:grid;grid-template-columns:68px 58px 135px 1fr 56px 28px;gap:6px;align-items:center;margin-bottom:6px;">
          <input type="text" data-field="pos" value="${esc(m.pos)}" placeholder="Pos" style="padding:5px 7px;border:1px solid #CBD5E1;border-radius:6px;font-size:12px;font-weight:700;">
          <input type="text" data-field="num" value="${esc(m.num)}" placeholder="#" style="padding:5px 7px;border:1px solid #CBD5E1;border-radius:6px;font-size:12px;font-weight:800;text-align:center;">
          <input type="text" data-field="name" value="${esc(m.name)}" placeholder="選手名" style="padding:5px 7px;border:1px solid #CBD5E1;border-radius:6px;font-size:12px;font-weight:700;">
          <input type="text" data-field="meta" value="${esc(m.meta)}" placeholder="身長/体重・特徴メモ (例: 180cm/85kg)" style="padding:5px 7px;border:1px solid #CBD5E1;border-radius:6px;font-size:12px;">
          <label style="display:inline-flex;align-items:center;gap:3px;font-size:11px;color:#B91C1C;font-weight:700;cursor:pointer;white-space:nowrap;">
            <input type="checkbox" data-field="alert" ${m.alert ? "checked" : ""}>注目
          </label>
          <button type="button" class="ex-m-del" data-list="${listKey}" data-idx="${idx}" style="border:none;background:#FEE2E2;color:#DC2626;border-radius:6px;height:26px;cursor:pointer;font-weight:800;">✕</button>
        </div>
      `;
    }

    function getMemberListRef(listKey) {
      if (listKey === "off0") return draft.offRows[0];
      if (listKey === "off1") return draft.offRows[1];
      if (listKey === "off2") return draft.offRows[2];
      if (listKey === "fg") return draft.fgMembers;
      if (listKey === "pc") return draft.pcMembers;
      return null;
    }

    function renderEditorBody() {
      syncTabButtons();
      if (activeTab === "member") {
        const sections = [
          { key: "off0", title: "OFF Member — OL (LT / LG / C / RG / RT)", list: draft.offRows[0] },
          { key: "off1", title: "OFF Member — QB / RB / TE", list: draft.offRows[1] },
          { key: "off2", title: "OFF Member — WR (X / Z / H)", list: draft.offRows[2] },
          { key: "fg",   title: "4th Down — FG Member (K / SN / HOL)", list: draft.fgMembers },
          { key: "pc",   title: "4th Down — PC / Punt Member (P / LS / PP)", list: draft.pcMembers }
        ];
        bodyEl.innerHTML = sections.map(sec => `
          <div style="background:#fff;border:1px solid #E2E8F0;border-radius:12px;padding:12px 14px;margin-bottom:12px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;">
              <div style="font-size:13px;font-weight:800;color:#0F172A;">${esc(sec.title)} <span style="font-size:11.5px;color:#64748B;font-weight:600;">(${sec.list.length}名)</span></div>
              <button type="button" class="ex-m-add" data-list="${sec.key}" style="border:1px solid #BFDBFE;background:#EFF6FF;color:#1D4ED8;border-radius:6px;padding:3px 10px;font-size:11.5px;font-weight:800;cursor:pointer;">＋ 選手追加</button>
            </div>
            ${sec.list.length
              ? sec.list.map((m, i) => renderMemberRowHtml(sec.key, i, m)).join("")
              : '<div style="font-size:12px;color:#94A3B8;padding:4px 0;">未登録（「＋ 選手追加」で登録できます）</div>'}
          </div>
        `).join("");

        bodyEl.querySelectorAll(".ex-m-row input").forEach(inp => {
          const row = inp.closest(".ex-m-row");
          const list = getMemberListRef(row.dataset.list);
          const idx = Number(row.dataset.idx);
          const field = inp.dataset.field;
          const handler = () => {
            if (!list || !list[idx]) return;
            list[idx][field] = inp.type === "checkbox" ? inp.checked : inp.value;
          };
          inp.oninput = handler;
          inp.onchange = handler;
        });
        bodyEl.querySelectorAll(".ex-m-add").forEach(btn => {
          btn.onclick = () => {
            const list = getMemberListRef(btn.dataset.list);
            if (!list) return;
            list.push({ pos: "", num: "", name: "", note: "", meta: "", alert: false });
            renderEditorBody();
          };
        });
        bodyEl.querySelectorAll(".ex-m-del").forEach(btn => {
          btn.onclick = () => {
            const list = getMemberListRef(btn.dataset.list);
            if (!list) return;
            list.splice(Number(btn.dataset.idx), 1);
            renderEditorBody();
          };
        });
      } else {
        bodyEl.innerHTML = `
          <div style="font-size:12px;color:#1E40AF;background:#EFF6FF;border:1px solid #BFDBFE;border-radius:10px;padding:9px 12px;margin-bottom:12px;line-height:1.55;">
            <b>📣 スクリプト連動：</b>ここで登録した <b>タイトル</b>（例: <code>Cadence : Crap Hut</code>）が、3. Walkthrough・4. 練習用の「📣 Cadence表示」ボタン1つで絵の上・中央に表示されます。<br>
            本文では <code>{blue:Hut}</code> / <code>{red:1回}</code> のように色付けも可能です。
          </div>
          ${draft.cadencePages.map((pg, pi) => `
            <div class="ex-cad-card" data-pidx="${pi}" style="background:#fff;border:1px solid #E2E8F0;border-radius:12px;padding:14px;margin-bottom:12px;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;">
                <span style="font-size:13px;font-weight:800;color:#0F172A;">Cadence ページ ${pi + 1}</span>
                ${draft.cadencePages.length > 1 ? `<button type="button" class="ex-cad-del-page" data-pidx="${pi}" style="border:none;background:#FEE2E2;color:#DC2626;border-radius:6px;padding:3px 9px;font-size:11.5px;font-weight:700;cursor:pointer;">このページを削除</button>` : ""}
              </div>
              <div style="margin-bottom:10px;">
                <label style="display:block;font-size:11.5px;font-weight:800;color:#334155;margin-bottom:4px;">タイトル（スクリプトの絵の上・中央に表示されます）</label>
                <input type="text" class="ex-cad-headline" data-pidx="${pi}" value="${esc(pg.headline)}" placeholder="例: Cadence : Crap Hut" style="width:100%;padding:7px 10px;border:1px solid #CBD5E1;border-radius:8px;font-size:13.5px;font-weight:800;">
              </div>
              <div style="margin-bottom:10px;">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                  <span style="font-size:11.5px;font-weight:800;color:#334155;">詳細項目</span>
                  <button type="button" class="ex-cad-add-item" data-pidx="${pi}" style="border:1px solid #BFDBFE;background:#EFF6FF;color:#1D4ED8;border-radius:6px;padding:3px 9px;font-size:11px;font-weight:800;cursor:pointer;">＋ 項目追加</button>
                </div>
                ${(pg.items || []).map((it, ii) => `
                  <div style="display:grid;grid-template-columns:150px 1fr 28px;gap:6px;align-items:start;margin-bottom:6px;">
                    <input type="text" class="ex-cad-item-h" data-pidx="${pi}" data-iidx="${ii}" value="${esc(it.heading)}" placeholder="例: ■通常" style="padding:5px 7px;border:1px solid #CBD5E1;border-radius:6px;font-size:12px;font-weight:700;">
                    <textarea class="ex-cad-item-b" data-pidx="${pi}" data-iidx="${ii}" rows="2" placeholder="例: クラップ後「{blue:Hut}」でスナップ。" style="padding:5px 7px;border:1px solid #CBD5E1;border-radius:6px;font-size:12px;font-family:inherit;resize:vertical;">${esc(it.body)}</textarea>
                    <button type="button" class="ex-cad-del-item" data-pidx="${pi}" data-iidx="${ii}" style="border:none;background:#FEE2E2;color:#DC2626;border-radius:6px;height:28px;cursor:pointer;font-weight:800;">✕</button>
                  </div>
                `).join("")}
              </div>
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:6px;border-top:1px dashed #E2E8F0;">
                <label style="border:1px solid #CBD5E1;background:#F8FAFC;color:#334155;border-radius:6px;padding:4px 10px;font-size:11.5px;font-weight:700;cursor:pointer;">
                  🖼️ 参考画像を添付（任意）
                  <input type="file" class="ex-cad-img-inp" data-pidx="${pi}" accept="image/*" style="display:none;">
                </label>
                ${pg.image ? `<img src="${pg.image}" style="height:44px;border-radius:6px;border:1px solid #CBD5E1;"><button type="button" class="ex-cad-del-img" data-pidx="${pi}" style="border:none;background:#FEE2E2;color:#DC2626;border-radius:6px;padding:3px 8px;font-size:11px;font-weight:700;cursor:pointer;">画像削除</button>` : '<span style="font-size:11px;color:#94A3B8;">画像なし</span>'}
              </div>
            </div>
          `).join("")}
          <button type="button" id="exCadAddPageBtn" style="border:1px dashed #93C5FD;background:#EFF6FF;color:#1D4ED8;border-radius:10px;padding:8px 14px;font-size:12px;font-weight:800;cursor:pointer;width:100%;">＋ Cadence ページを追加</button>
        `;

        bodyEl.querySelectorAll(".ex-cad-headline").forEach(inp => {
          inp.oninput = () => { draft.cadencePages[Number(inp.dataset.pidx)].headline = inp.value; };
        });
        bodyEl.querySelectorAll(".ex-cad-item-h").forEach(inp => {
          inp.oninput = () => { draft.cadencePages[Number(inp.dataset.pidx)].items[Number(inp.dataset.iidx)].heading = inp.value; };
        });
        bodyEl.querySelectorAll(".ex-cad-item-b").forEach(inp => {
          inp.oninput = () => { draft.cadencePages[Number(inp.dataset.pidx)].items[Number(inp.dataset.iidx)].body = inp.value; };
        });
        bodyEl.querySelectorAll(".ex-cad-add-item").forEach(btn => {
          btn.onclick = () => {
            draft.cadencePages[Number(btn.dataset.pidx)].items.push({ heading: "", body: "" });
            renderEditorBody();
          };
        });
        bodyEl.querySelectorAll(".ex-cad-del-item").forEach(btn => {
          btn.onclick = () => {
            draft.cadencePages[Number(btn.dataset.pidx)].items.splice(Number(btn.dataset.iidx), 1);
            renderEditorBody();
          };
        });
        bodyEl.querySelectorAll(".ex-cad-del-page").forEach(btn => {
          btn.onclick = () => {
            draft.cadencePages.splice(Number(btn.dataset.pidx), 1);
            renderEditorBody();
          };
        });
        bodyEl.querySelectorAll(".ex-cad-img-inp").forEach(inp => {
          inp.onchange = async () => {
            const file = inp.files && inp.files[0];
            if (!file) return;
            try {
              const dataUrl = await compressImageFileToDataUrl(file);
              draft.cadencePages[Number(inp.dataset.pidx)].image = dataUrl;
              renderEditorBody();
            } catch (err) {
              alert("画像の読み込みに失敗しました: " + (err.message || err));
            }
          };
        });
        bodyEl.querySelectorAll(".ex-cad-del-img").forEach(btn => {
          btn.onclick = () => {
            draft.cadencePages[Number(btn.dataset.pidx)].image = "";
            renderEditorBody();
          };
        });
        const addPgBtn = bodyEl.querySelector("#exCadAddPageBtn");
        if (addPgBtn) {
          addPgBtn.onclick = () => {
            draft.cadencePages.push({ pageTitle: "Cadence", headline: "", items: [{ heading: "■通常", body: "" }], image: "" });
            renderEditorBody();
          };
        }
      }
    }

    tabMemBtn.onclick = () => { activeTab = "member"; renderEditorBody(); };
    tabCadBtn.onclick = () => { activeTab = "cadence"; renderEditorBody(); };
    renderEditorBody();

    ov.querySelector("#exEdSaveBtn").onclick = async () => {
      const saveBtn = ov.querySelector("#exEdSaveBtn");
      saveBtn.disabled = true;
      saveBtn.textContent = "⏳ 保存中...";
      try {
        const cleanMember = m => ({
          pos: String(m.pos || "").trim(),
          num: String(m.num || "").trim(),
          name: String(m.name || "").trim(),
          note: String(m.note || "").trim(),
          meta: String(m.meta || "").trim(),
          alert: !!m.alert
        });
        const hasMemberContent = m => !!(m.pos || m.num || m.name || m.meta);
        const cleanPages = draft.cadencePages.map(p => ({
          pageTitle: "Cadence",
          headline: String(p.headline || "").trim(),
          items: (p.items || []).map(it => ({ heading: String(it.heading || "").trim(), body: String(it.body || "").trim() }))
            .filter(it => it.heading || it.body),
          image: p.image || ""
        })).filter(p => p.headline || p.items.length || p.image);

        const nextExtra = Object.assign({}, cur, {
          teamName: draft.teamName,
          memberList: {
            numColor: draft.numColor || "#0432FF",
            offTitle: "OFF Member List",
            offRows: draft.offRows.map(grp => grp.map(cleanMember).filter(hasMemberContent)),
            fourthTitle: "4th Down Member List",
            fgTitle: "FG Member",
            fgMembers: draft.fgMembers.map(cleanMember).filter(hasMemberContent),
            pcTitle: "PC Member",
            pcMembers: draft.pcMembers.map(cleanMember).filter(hasMemberContent)
          },
          cadencePages: cleanPages,
          cadence: cleanPages[0] || { pageTitle: "Cadence", headline: "", items: [], image: "" }
        });

        MASTER_STATE.extra = nextExtra;
        invalidateBridgeCache();
        if (window.TBScoutingExtra && window.TBScoutingExtra.saveExtraData) {
          window.TBScoutingExtra.saveExtraData(nextExtra);
        }
        await saveExtraToCloud(nextExtra);
        updateExtraPdfStatusUI();
        if (MASTER_STATE.activeTab === "member" || MASTER_STATE.activeTab === "cadence") {
          renderEmbeddedTab(MASTER_STATE.activeTab, true);
        }
        if (typeof window.syncScriptCadenceButtons === "function") window.syncScriptCadenceButtons();
        close();
      } catch (err) {
        console.error("Extra editor save error:", err);
        alert("保存に失敗しました: " + (err.message || err));
        saveBtn.disabled = false;
        saveBtn.textContent = "💾 保存して反映";
      }
    };
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindMasterEvents);
  } else {
    bindMasterEvents();
  }
})();
