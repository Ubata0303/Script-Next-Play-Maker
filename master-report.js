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

  // Respond to iframe postMessage requests (works on both https:// and file://)
  window.addEventListener("message", ev => {
    if (ev && ev.data && ev.data.type === "SCOUT_MASTER_REQ_DATA" && ev.source) {
      try {
        const payload = buildUnifiedPayload();
        ev.source.postMessage({ type: "SCOUT_MASTER_DATA", payload }, "*");
      } catch (e) {
        console.warn("postMessage bridge error:", e);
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
        if (MASTER_STATE.activeTab !== "dashboard") renderEmbeddedTab(MASTER_STATE.activeTab, true);
      };
    });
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
    panel.innerHTML = `
      <div style="background:#fff;border:1px solid #E2E8F0;border-radius:14px;overflow:hidden;box-shadow:0 2px 10px rgba(15,23,42,0.05);">
        <iframe src="${url}${sep}_t=${bust}" data-sig="${esc(MASTER_STATE.cachedBridgeSig)}" style="width:100%;height:82vh;min-height:680px;border:none;display:block;background:#F8FAFC;"></iframe>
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
    if (det) det.textContent = `OFFメンバー: ${offCnt}名 ／ 4th Down: ${fourthCnt}名 ／ Cadence: ${cadCnt}ページ`;
    panel.style.display = "block";
  }

  async function saveExtraToCloud(extraObj) {
    const curWs = (typeof CLOUD_STATE !== "undefined" && CLOUD_STATE.wsId) ? CLOUD_STATE.wsId : "default";
    try {
      const k = getLocalExtraStorageKey(curWs);
      if (extraObj) localStorage.setItem(k, JSON.stringify(extraObj));
      else localStorage.removeItem(k);
    } catch (_) {}
    if (typeof isCloudActive !== "function" || !isCloudActive()) return;
    const wsId = CLOUD_STATE.wsId;
    const wsRef = CLOUD_STATE.db.collection("workspaces").doc(wsId);
    if (typeof beginCloudSync === "function") beginCloudSync("⏳ Member/Cadence保存中...");
    try {
      if (typeof deleteChunksByPrefix === "function") await deleteChunksByPrefix(wsRef, "extra_");
      if (!extraObj) {
        await wsRef.set({ extraMeta: null, updatedAt: Date.now() }, { merge: true });
      } else {
        const jsonStr = JSON.stringify(extraObj);
        const chunkCount = await writeChunkedString(wsRef, "extra", jsonStr);
        await wsRef.set({
          extraMeta: { chunkCount, storedBytes: new Blob([jsonStr]).size, updatedAt: Date.now() },
          updatedAt: Date.now()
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
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
    }
    if (typeof isCloudActive !== "function" || !isCloudActive()) {
      try {
        const raw = localStorage.getItem(getLocalExtraStorageKey(curWs)) || localStorage.getItem("scout_master_extra_local");
        MASTER_STATE.extra = raw ? JSON.parse(raw) : null;
      } catch (_) { MASTER_STATE.extra = null; }
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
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
      } else {
        MASTER_STATE.extra = null;
      }
      invalidateBridgeCache();
      updateExtraPdfStatusUI();
      renderTargetGamesBar();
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

    const drawings = getTargetDrawings();
    const games = [...new Set(plays.map(p => p.game).filter(Boolean))].sort();
    const wsName = getWorkspaceName();
    const defaultTitle = MASTER_STATE.targetGames.size > 0
      ? `${wsName}（${games.length}試合）`
      : wsName;
    let savedPw = "";
    try { savedPw = localStorage.getItem(PASS_REMEMBER_KEY) || ""; } catch (_) {}

    const ov = document.createElement("div");
    ov.id = "mobilePublishOverlay";
    ov.style.cssText = "position:fixed;inset:0;z-index:10050;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(2px);";
    ov.innerHTML = `
      <div style="background:#fff;border-radius:16px;padding:22px 24px;width:min(520px,95vw);max-height:90vh;overflow-y:auto;box-shadow:0 24px 60px rgba(15,23,42,0.3);color:#0F172A;" onclick="event.stopPropagation();">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <h3 style="margin:0;font-size:17px;font-weight:800;">📱 スマホ版へワンクリック配信</h3>
          <button type="button" id="pubCloseBtn" style="border:none;background:#F1F5F9;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:800;">✕</button>
        </div>
        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:11px 13px;font-size:12.5px;line-height:1.6;margin-bottom:14px;">
          <div><strong>配信チーム名:</strong> ${esc(wsName)}</div>
          <div><strong>対象試合 (${games.length}試合):</strong> ${esc(games.join(" / "))}</div>
          <div><strong>データ内訳:</strong> ${plays.length}スナップ ／ Draw作図 ${drawings.length}枚 ／ Member・Cadence ${MASTER_STATE.extra ? "あり" : "なし"}</div>
        </div>
        <div style="margin-bottom:12px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin-bottom:4px;">配信先レポート（同じ相手でも複数作成できます）</label>
          <select id="pubTargetSelect" style="width:100%;padding:9px 11px;border:1px solid #CBD5E1;border-radius:8px;font-size:13px;font-weight:700;background:#fff;color:#0F172A;">
            <option value="__NEW__">➕ 新しいレポートとして追加</option>
          </select>
        </div>
        <div style="margin-bottom:12px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin-bottom:4px;">レポート名（スマホ側の切替メニューに表示）</label>
          <input type="text" id="pubTeamTitle" value="${esc(defaultTitle)}" placeholder="例: 関学 Big Gameのみ / 関学 2025年のみ" style="width:100%;padding:9px 11px;border:1px solid #CBD5E1;border-radius:8px;font-size:13.5px;font-weight:700;">
        </div>
        <div style="margin-bottom:10px;">
          <label style="display:block;font-size:12px;font-weight:700;color:#334155;margin-bottom:4px;">選手用 合言葉パスワード（6文字以上・暗号化保護）</label>
          <input type="password" id="pubPassInput" value="${esc(savedPw)}" placeholder="選手に共有する合言葉を入力" style="width:100%;padding:9px 11px;border:1px solid #CBD5E1;border-radius:8px;font-size:14px;">
          <label style="display:inline-flex;align-items:center;gap:6px;margin-top:6px;font-size:11.5px;color:#475569;cursor:pointer;">
            <input type="checkbox" id="pubRememberPw" ${savedPw ? "checked" : ""}> このPCにパスワードを記憶（同じ合言葉ならスマホ切替時も入力不要）
          </label>
        </div>
        <div id="pubErrMsg" style="display:none;color:#DC2626;font-size:12px;font-weight:700;margin-bottom:10px;"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
          <button type="button" id="pubCancelBtn" class="sc-btn-ghost" style="padding:8px 14px;">キャンセル</button>
          <button type="button" id="pubRunBtn" class="sc-btn-primary" style="padding:8px 18px;background:#059669;">🚀 今すぐスマホへ配信</button>
        </div>
        <div style="margin-top:16px;padding-top:12px;border-top:1px solid #E2E8F0;">
          <div style="font-size:12px;font-weight:800;color:#475569;margin-bottom:8px;">📋 現在スマホ版に公開中のレポート一覧</div>
          <div id="pubReportListBox" style="font-size:12px;color:#64748B;">⏳ 読み込み中...</div>
        </div>
      </div>
    `;
    document.body.appendChild(ov);
    const close = () => ov.remove();
    ov.onclick = close;
    document.getElementById("pubCloseBtn").onclick = close;
    document.getElementById("pubCancelBtn").onclick = close;

    let currentManifest = { reports: [], defaultReportId: "" };
    const targetSel = document.getElementById("pubTargetSelect");
    const titleInp = document.getElementById("pubTeamTitle");
    const listBox = document.getElementById("pubReportListBox");

    function renderPublishedListUI() {
      const prevVal = targetSel.value;
      const reps = currentManifest.reports || [];
      targetSel.innerHTML = `<option value="__NEW__">➕ 新しいレポートとして追加</option>` +
        reps.map(r => `<option value="${esc(r.id)}">🔄 上書き更新：${esc(r.title)}（${(r.games || []).length}試合 / ${formatShortDate(r.updatedAt)}）</option>`).join("");
      if (prevVal && reps.some(r => r.id === prevVal)) {
        targetSel.value = prevVal;
      }

      if (!reps.length) {
        listBox.innerHTML = '<div style="color:#94A3B8;font-size:12px;">まだ公開中のレポートはありません。</div>';
        return;
      }
      listBox.innerHTML = reps.map(r => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border:1px solid #E2E8F0;border-radius:8px;background:#F8FAFC;margin-bottom:6px;">
          <div style="min-width:0;flex:1;">
            <div style="font-weight:700;color:#0F172A;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(r.title)}</div>
            <div style="font-size:11px;color:#64748B;">${(r.games || []).length}試合 ・ ${r.playCount || 0}スナップ ・ 更新 ${esc(formatShortDate(r.updatedAt))}</div>
          </div>
          <button type="button" data-del-rep="${esc(r.id)}" style="border:1px solid #FECDD3;background:#FFF1F2;color:#BE123C;border-radius:6px;padding:4px 9px;font-size:11.5px;font-weight:700;cursor:pointer;flex-shrink:0;">🗑 削除</button>
        </div>
      `).join("");

      listBox.querySelectorAll("button[data-del-rep]").forEach(delBtn => {
        delBtn.onclick = async () => {
          const rid = delBtn.dataset.delRep;
          const targetRep = (currentManifest.reports || []).find(x => x.id === rid);
          if (!targetRep) return;
          if (!confirm(`公開中のレポート「${targetRep.title}」をスマホ版から削除しますか？`)) return;
          delBtn.disabled = true;
          delBtn.textContent = "削除中...";
          try {
            const docRef = CLOUD_STATE.db.collection("published").doc(rid);
            await deletePublishedDocChunks(docRef);
            if (rid !== "latest") {
              await docRef.delete().catch(() => {});
            }
            const nextReports = (currentManifest.reports || []).filter(x => x.id !== rid);
            const nextDefault = (currentManifest.defaultReportId === rid)
              ? ((nextReports[0] && nextReports[0].id) || "")
              : currentManifest.defaultReportId;
            const pubLatestRef = CLOUD_STATE.db.collection("published").doc("latest");
            const updateObj = {
              reportsJson: JSON.stringify(nextReports),
              defaultReportId: nextDefault,
              updatedAt: Date.now()
            };
            if (rid === "latest") {
              updateObj.chunkCount = 0;
            }
            await pubLatestRef.set(updateObj, { merge: true });
            currentManifest = { reports: nextReports, defaultReportId: nextDefault };
            renderPublishedListUI();
          } catch (err) {
            console.error("Delete report error:", err);
            alert("削除に失敗しました: " + (err.message || err));
            delBtn.disabled = false;
            delBtn.textContent = "🗑 削除";
          }
        };
      });
    }

    targetSel.onchange = () => {
      const v = targetSel.value;
      if (v === "__NEW__") {
        titleInp.value = defaultTitle;
      } else {
        const hit = (currentManifest.reports || []).find(r => r.id === v);
        if (hit && hit.title) titleInp.value = hit.title;
      }
    };

    fetchPublishedManifest().then(m => {
      currentManifest = m;
      renderPublishedListUI();
    }).catch(err => {
      console.warn("fetchPublishedManifest error:", err);
      listBox.innerHTML = '<div style="color:#94A3B8;font-size:12px;">公開一覧の取得に失敗しました（新規配信はそのまま実行できます）。</div>';
    });

    document.getElementById("pubRunBtn").onclick = async () => {
      const title = (titleInp.value || "").trim() || defaultTitle;
      const pw = (document.getElementById("pubPassInput").value || "").trim();
      const rem = document.getElementById("pubRememberPw").checked;
      const errEl = document.getElementById("pubErrMsg");
      const btn = document.getElementById("pubRunBtn");
      const selectedTarget = targetSel.value || "__NEW__";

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

        // 最新の公開一覧を再取得して競合を防止
        try { currentManifest = await fetchPublishedManifest(); } catch (_) {}

        const isNew = selectedTarget === "__NEW__";
        const reportId = isNew
          ? `rep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
          : selectedTarget;

        invalidateBridgeCache();
        const payload = buildUnifiedPayload(title);
        const encrypted = await encryptPayload(payload, pw);
        const encStr = JSON.stringify(encrypted);
        const chunks = [];
        for (let i = 0; i < encStr.length; i += MASTER_CHUNK_SIZE) {
          chunks.push(encStr.slice(i, i + MASTER_CHUNK_SIZE));
        }

        const now = Date.now();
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

        if (reportId !== "latest") {
          await targetDocRef.set(entryMeta);
        }

        const nextReports = [entryMeta, ...(currentManifest.reports || []).filter(r => r.id !== reportId)];
        const pubLatestRef = CLOUD_STATE.db.collection("published").doc("latest");
        const latestUpdate = {
          reportsJson: JSON.stringify(nextReports),
          defaultReportId: reportId,
          updatedAt: now
        };
        if (reportId === "latest") {
          Object.assign(latestUpdate, {
            teamName: title,
            chunkCount: chunks.length,
            playCount: plays.length,
            drawingCount: drawings.length,
            games: games,
            hasExtra: !!MASTER_STATE.extra,
            publishedAt: payload.exportedAt
          });
        }
        await pubLatestRef.set(latestUpdate, { merge: true });

        const viewerUrl = new URL("viewer/livereport.html", location.href).href;
        close();
        if (confirm(`✅ スマホ版への配信が完了しました！\n「${title}」（${plays.length}スナップ・図面${drawings.length}枚 / 公開中 全${nextReports.length}件）\n\nスマホ版URL（1本で全レポート切替可）:\n${viewerUrl}\n\n「OK」を押すとスマホ版URLをクリップボードにコピーします。`)) {
          try { await navigator.clipboard.writeText(viewerUrl); } catch (_) {}
        }
      } catch (err) {
        console.error("Mobile publish error:", err);
        errEl.textContent = "配信エラー: " + (err.message || err);
        errEl.style.display = "block";
        btn.disabled = false;
        btn.textContent = "🚀 今すぐスマホへ配信";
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
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindMasterEvents);
  } else {
    bindMasterEvents();
  }
})();
