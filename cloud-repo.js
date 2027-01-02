/**
 * KMA · Tủ đề — Module Kho đám mây (frontend độc lập)
 * Thay hằng CLOUD_API_BASE bằng URL Cloudflare Worker của bạn sau khi deploy.
 */
(function () {
  'use strict';

  /* ===== CẤU HÌNH DUY NHẤT ===== */
  const CLOUD_API_BASE = 'https://kma-cloud-worker.nguyenhung710k.workers.dev';

  const TURNSTILE_SITE_KEY = '0x4AAAAAAHNhsnJaY1zCHBbv';

  const STORAGE_KEY = 'kma_cloud_v1';
  const EXPECTED_SCHEMA_VERSION = 1;
  const UPLOAD_TIMEOUT_MS = 300_000; // KHÔNG đặt 10s vì GAS có cold start
  const TIMEOUT_LOCK_SEC = 10;
  const DOWNLOAD_TIMEOUT_MS = 25_000;
  const CATALOG_TIMEOUT_MS = 18_000;
  const ALLOWED_EXT = ['.json', '.md'];
  const DRIVE_DIRECT_RE = /^https:\/\/drive\.google\.com\/uc\?export=download&id=[A-Za-z0-9_-]{10,120}$/;
  const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

  const KIND_ALIAS = {
    single: 'single', one: 'single', radio: 'single', mcq: 'single',
    multiple: 'multi', multi: 'multi', 'multi-select': 'multi', multiselect: 'multi',
    multichoice: 'multi', checkbox: 'multi',
    fill: 'fill', text: 'fill', input: 'fill', short: 'fill', blank: 'fill',
    'fill-in': 'fill', fillin: 'fill'
  };

  /* ===== STATE ===== */
  const state = {
    isOpen: false,
    tab: 'download', // 'download' | 'upload'
    loadingCatalog: false,
    catalog: null,
    catalogFetchedAt: 0,
    catalogWarning: '',
    schemaMismatch: null,
    search: '',
    selectedSlug: '*',
    onlyTrusted: false,
    downloadingId: '',
    downloadStatus: null, // { type: 'ok'|'err'|'warn', text, directUrl? }
    confirmItem: null, // { folder, item }
    // Upload state machine: idle | validating | uploading | cooldown | error
    uploadStatus: 'idle',
    uploadMessage: '',
    uploadMessageType: '', // 'ok' | 'err' | 'warn'
    uploadFolderSlug: '',
    uploadFile: null, // { rawName, fileName, kind, content, sizeBytes, valid, error, count }
    uploadNote: '',
    cooldownTimer: null
  };

  function app() {
    return window.KMA_APP || null;
  }

  function esc(s) {
    const bridge = app();
    if (bridge && typeof bridge.esc === 'function') return bridge.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fold(s) {
    const bridge = app();
    if (bridge && typeof bridge.nFold === 'function') return bridge.nFold(String(s || ''));
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase();
  }

  function apiBase() {
    return String(CLOUD_API_BASE || '').trim().replace(/\/+$/, '');
  }

  function isConfigured() {
    const base = apiBase();
    return /^https?:\/\//i.test(base) && !base.includes('<') && !base.includes('>');
  }

  /* ===== LOCAL STORAGE ===== */
  function readStore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { catalogCache: null, importedMap: {}, cooldownUntil: 0 };
      const parsed = JSON.parse(raw);
      return {
        catalogCache: parsed && parsed.catalogCache ? parsed.catalogCache : null,
        importedMap: parsed && parsed.importedMap && typeof parsed.importedMap === 'object' ? parsed.importedMap : {},
        cooldownUntil: Number(parsed && parsed.cooldownUntil) || 0
      };
    } catch {
      return { catalogCache: null, importedMap: {}, cooldownUntil: 0 };
    }
  }

  function writeStore(patch) {
    const cur = readStore();
    const next = Object.assign({}, cur, patch);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota errors
    }
    return next;
  }

  function getCooldownRemainingSec() {
    const until = readStore().cooldownUntil;
    const diff = until - Date.now();
    return diff > 0 ? Math.ceil(diff / 1000) : 0;
  }

  function setCooldownSec(sec) {
    const s = Math.max(1, Math.ceil(Number(sec) || 1));
    writeStore({ cooldownUntil: Date.now() + s * 1000 });
    startCooldownTicker();
  }

  function stopCooldownTicker() {
    if (state.cooldownTimer) {
      clearInterval(state.cooldownTimer);
      state.cooldownTimer = null;
    }
  }

  function startCooldownTicker() {
    stopCooldownTicker();
    if (getCooldownRemainingSec() <= 0) return;
    if (state.uploadStatus !== 'uploading') state.uploadStatus = 'cooldown';
    state.cooldownTimer = setInterval(function () {
      if (!state.isOpen || !document.getElementById('cloudModalRoot')) {
        stopCooldownTicker();
        return;
      }
      const rem = getCooldownRemainingSec();
      if (rem <= 0) {
        stopCooldownTicker();
        if (state.uploadStatus === 'cooldown') state.uploadStatus = 'idle';
      }
      updateUploadControls();
    }, 500);
  }

  /* ===== UTILITIES ===== */
  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  function fmtTime(ms) {
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleString('vi-VN', {
        hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric'
      });
    } catch {
      return '';
    }
  }

  function utf8Bytes(str) {
    return new TextEncoder().encode(str).byteLength;
  }

  function normalizeContent(text) {
    return String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function sanitizeFileName(raw) {
    if (typeof raw !== 'string') return { ok: false, message: 'Tên file không hợp lệ.' };
    let s = raw.normalize('NFC');
    s = s.replace(/[\/\\]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"|?*]/g, '');
    while (s.indexOf('..') >= 0) s = s.replace(/\.\./g, '');
    s = s.trim().replace(/^\.+/, '');

    const dotIdx = s.lastIndexOf('.');
    if (dotIdx <= 0) return { ok: false, message: 'Tên file phải có đuôi .json hoặc .md.' };
    const ext = s.slice(dotIdx).toLowerCase();
    if (ALLOWED_EXT.indexOf(ext) < 0) return { ok: false, message: 'Chỉ chấp nhận file .json hoặc .md.' };
    let base = s.slice(0, dotIdx).trim().replace(/\.+$/, '');
    if (!base) return { ok: false, message: 'Tên file không hợp lệ.' };
    const maxBase = 120 - ext.length;
    if (base.length > maxBase) base = base.slice(0, maxBase).trim();
    if (!base) return { ok: false, message: 'Tên file không hợp lệ sau chuẩn hóa.' };
    return { ok: true, fileName: base + ext, ext, kind: ext === '.json' ? 'quiz' : 'note' };
  }

  function answerIndex(x) {
    if (typeof x !== 'number' && (typeof x !== 'string' || !x.trim())) return NaN;
    if (typeof x === 'string' && /^[A-Z]$/i.test(x.trim())) {
      return x.trim().toUpperCase().charCodeAt(0) - 65;
    }
    return Number(x);
  }

  function validateQuizObject(parsed) {
    let questions;
    if (Array.isArray(parsed)) {
      questions = parsed;
    } else if (parsed && typeof parsed === 'object') {
      questions = parsed.questions || parsed.quizQuestions || parsed.items;
      const assets = parsed.assets != null ? parsed.assets : {};
      if (typeof assets !== 'object' || Array.isArray(assets)) {
        return { ok: false, message: 'Trường assets phải là đối tượng JSON hợp lệ.' };
      }
    } else {
      return { ok: false, message: 'JSON phải là mảng câu hỏi hoặc đối tượng { title, questions: [...] }.' };
    }

    if (!Array.isArray(questions) || !questions.length) {
      return { ok: false, message: 'File không có mảng câu hỏi hoặc mảng câu hỏi đang rỗng.' };
    }

    for (let i = 0; i < questions.length; i++) {
      const item = questions[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, message: 'Câu ' + (i + 1) + ' không phải đối tượng hợp lệ.' };
      }
      let rawKind = item.kind != null ? item.kind : (item.qtype != null ? item.qtype : null);
      if (rawKind == null && typeof item.type === 'string' && KIND_ALIAS[item.type.trim().toLowerCase()]) {
        rawKind = item.type;
      }
      let kind;
      if (rawKind != null) {
        kind = KIND_ALIAS[String(rawKind).trim().toLowerCase()];
        if (!kind) {
          return {
            ok: false,
            message: 'Câu ' + (i + 1) + ' có kind không hợp lệ: "' + rawKind + '". Chỉ dùng single, multiple hoặc fill.'
          };
        }
      } else {
        kind = Array.isArray(item.correct) ? 'multi' : 'single';
      }

      const stem = item.question != null ? item.question : (item.stem != null ? item.stem : item.text);
      if (typeof stem !== 'string' || !stem.trim()) {
        return { ok: false, message: 'Câu ' + (i + 1) + ' thiếu nội dung câu hỏi (question/stem/text).' };
      }

      const rawOpts = item.answers != null ? item.answers : (item.opts != null ? item.opts : item.options);
      const rawCorrect = item.correct != null ? item.correct : item.ans;

      if (kind === 'fill') {
        let list = Array.isArray(rawOpts) ? rawOpts : (typeof rawOpts === 'string' ? [rawOpts] : []);
        if (!list.length) {
          const c = item.accept != null ? item.accept : (item.answer != null ? item.answer : rawCorrect);
          list = Array.isArray(c) ? c : (c != null ? [c] : []);
        }
        const accepted = [];
        for (let fi = 0; fi < list.length; fi++) {
          if (list[fi] == null || typeof list[fi] === 'object') {
            return { ok: false, message: 'Câu ' + (i + 1) + ' có đáp án điền không hợp lệ.' };
          }
          const sv = String(list[fi]).trim();
          if (sv && accepted.indexOf(sv) < 0) accepted.push(sv);
        }
        if (!accepted.length) {
          return { ok: false, message: 'Câu ' + (i + 1) + ' (điền đáp án) cần ít nhất 1 đáp án chấp nhận được.' };
        }
      } else {
        if (!Array.isArray(rawOpts) || rawOpts.length < 2) {
          return { ok: false, message: 'Câu ' + (i + 1) + ' cần mảng answers/opts/options gồm ít nhất 2 phương án.' };
        }
        for (let oi = 0; oi < rawOpts.length; oi++) {
          if (rawOpts[oi] == null || typeof rawOpts[oi] === 'object') {
            return { ok: false, message: 'Câu ' + (i + 1) + ' có phương án không phải văn bản.' };
          }
          if (!String(rawOpts[oi]).trim()) {
            return { ok: false, message: 'Câu ' + (i + 1) + ' có phương án rỗng.' };
          }
        }
        if (kind === 'multi') {
          const arr = Array.isArray(rawCorrect) ? rawCorrect : (rawCorrect == null ? [] : [rawCorrect]);
          if (!arr.length) {
            return { ok: false, message: 'Câu ' + (i + 1) + ' (nhiều đáp án) thiếu mảng correct.' };
          }
          const seen = new Set();
          for (let mi = 0; mi < arr.length; mi++) {
            const idx = answerIndex(arr[mi]);
            if (!Number.isInteger(idx) || idx < 0 || idx >= rawOpts.length || seen.has(idx)) {
              return { ok: false, message: 'Câu ' + (i + 1) + ' (nhiều đáp án) có correct không hợp lệ hoặc trùng.' };
            }
            seen.add(idx);
          }
        } else {
          const idx = answerIndex(rawCorrect);
          if (!Number.isInteger(idx) || idx < 0 || idx >= rawOpts.length) {
            return { ok: false, message: 'Câu ' + (i + 1) + ' có correct không hợp lệ (0-based hoặc A-Z).' };
          }
        }
      }
    }
    return { ok: true, count: questions.length };
  }

  function validateContent(content, kind) {
    if (kind === 'note') {
      if (!content.trim()) return { ok: false, message: 'File Markdown không được để trống.' };
      if (content.indexOf('\u0000') >= 0) return { ok: false, message: 'File Markdown chứa ký tự nhị phân không hợp lệ.' };
      return { ok: true, count: 0 };
    }
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      return {
        ok: false,
        message: 'File .json bắt buộc là JSON thuần hợp lệ (không nhận cú pháp const quizQuestions = [...] hay JS/HTML).'
      };
    }
    return validateQuizObject(parsed);
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
    try {
      // Không gửi header Cache-Control thủ công để tránh phát sinh preflight CORS
      return await fetch(url, Object.assign({}, options || {}, { signal: ctrl.signal }));
    } finally {
      clearTimeout(timer);
    }
  }

  function publicUploadLimits() {
    const pu = state.catalog && state.catalog.publicUpload ? state.catalog.publicUpload : {};
    return {
      mode: pu.mode === 'community' ? 'community' : 'pending',
      maxBytes: Number(pu.maxBytes) > 0 ? Number(pu.maxBytes) : 1048576,
      cooldownSec: Number(pu.cooldownSec) > 0 ? Number(pu.cooldownSec) : 10,
      maxNoteLen: Number(pu.maxNoteLen) > 0 ? Number(pu.maxNoteLen) : 250
    };
  }

  function safeDirectDriveUrl(fileId, suggestedUrl) {
    if (typeof suggestedUrl === 'string' && DRIVE_DIRECT_RE.test(suggestedUrl)) return suggestedUrl;
    if (DRIVE_ID_RE.test(String(fileId || ''))) {
      return 'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(fileId);
    }
    return '';
  }

  /* ===== CATALOG LOADING ===== */
  async function loadCatalog(forceRefresh) {
    const store = readStore();
    if (!forceRefresh && store.catalogCache && store.catalogCache.data && !state.catalog) {
      applyCatalogObject(store.catalogCache.data, store.catalogCache.fetchedAt, '');
    }

    if (!isConfigured()) {
      state.loadingCatalog = false;
      state.catalogWarning = 'Chưa cấu hình CLOUD_API_BASE trong cloud-repo.js. Hãy làm theo hướng dẫn trong DEPLOY_CLOUD.md.';
      renderModal();
      return;
    }

    state.loadingCatalog = true;
    state.catalogWarning = '';
    renderModal();

    try {
      const res = await fetchWithTimeout(apiBase() + '/index', { method: 'GET' }, CATALOG_TIMEOUT_MS);
      const rawText = await res.text();
      let body = null;
      try { body = JSON.parse(rawText); } catch {}

      if (!res.ok || (body && body.ok === false)) {
        const msg = (body && body.error && body.error.message) || ('Lỗi tải danh mục (HTTP ' + res.status + ').');
        throw new Error(msg);
      }

      if (!body || typeof body !== 'object' || !Array.isArray(body.folders)) {
        throw new Error('Dữ liệu danh mục không đúng định dạng.');
      }

      const now = Date.now();
      writeStore({ catalogCache: { data: body, fetchedAt: now } });
      applyCatalogObject(body, now, '');
    } catch (err) {
      const cached = readStore().catalogCache;
      const errMsg = err && err.name === 'AbortError'
        ? 'Kết nối kho đám mây quá thời gian chờ.'
        : (err && err.message ? err.message : 'Không thể kết nối kho đám mây.');
      if (cached && cached.data) {
        applyCatalogObject(
          cached.data,
          cached.fetchedAt,
          'Đang dùng bản cache cũ (' + fmtTime(cached.fetchedAt) + ') do: ' + errMsg
        );
      } else {
        state.catalog = null;
        state.catalogWarning = errMsg;
      }
    } finally {
      state.loadingCatalog = false;
      renderModal();
    }
  }

  function applyCatalogObject(data, fetchedAt, warning) {
    const version = Number(data && data.schemaVersion);
    if (version !== EXPECTED_SCHEMA_VERSION) {
      state.schemaMismatch = { got: data && data.schemaVersion, expected: EXPECTED_SCHEMA_VERSION };
      state.catalog = null;
      state.catalogFetchedAt = fetchedAt || 0;
      state.catalogWarning = warning || '';
      return;
    }
    state.schemaMismatch = null;
    state.catalog = data;
    state.catalogFetchedAt = fetchedAt || 0;
    state.catalogWarning = warning || '';

    const uploadFolders = (data.folders || []).filter(function (f) { return f && f.allowPublicUpload === true; });
    if (uploadFolders.length && !uploadFolders.some(function (f) { return f.slug === state.uploadFolderSlug; })) {
      state.uploadFolderSlug = uploadFolders[0].slug;
    }
  }

  /* ===== DOWNLOAD & IMPORT ADAPTER ===== */
  function requestDownload(folder, item) {
    if (!item || state.downloadingId) return;
    if (item.trusted === false) {
      state.confirmItem = { folder, item };
      renderModal();
      return;
    }
    executeDownload(folder, item);
  }

  async function executeDownload(folder, item) {
    state.confirmItem = null;
    state.downloadingId = item.id;
    state.downloadStatus = null;
    renderModal();

    try {
      const res = await fetchWithTimeout(
        apiBase() + '/file/' + encodeURIComponent(item.id),
        { method: 'GET' },
        DOWNLOAD_TIMEOUT_MS
      );
      const rawText = await res.text();
      let maybeErr = null;
      if (!res.ok) {
        try { maybeErr = JSON.parse(rawText); } catch {}
      }

      if (!res.ok || (maybeErr && maybeErr.ok === false)) {
        const code = maybeErr && maybeErr.error ? maybeErr.error.code : '';
        const msg = (maybeErr && maybeErr.error && maybeErr.error.message) || ('Tải file thất bại (HTTP ' + res.status + ').');
        if (code === 'USE_DIRECT_LINK') {
          const directUrl = safeDirectDriveUrl(item.id, maybeErr && maybeErr.data && maybeErr.data.directUrl);
          if (directUrl) {
            window.open(directUrl, '_blank', 'noopener,noreferrer');
          }
          state.downloadStatus = {
            type: 'warn',
            text: 'Google Drive chặn tải qua proxy. Đã mở link tải trực tiếp ở tab mới (hoặc bấm link bên dưới nếu trình duyệt chặn popup).',
            directUrl
          };
          state.downloadingId = '';
          renderModal();
          return;
        }
        throw new Error(msg);
      }

      const bridge = app();
      if (!bridge) throw new Error('Không tìm thấy giao diện kết nối với ứng dụng chính.');

      const mime = item.kind === 'quiz' ? 'application/json' : 'text/markdown';
      const fileObj = new File([rawText], item.name, { type: mime });
      const folderName = folder && folder.name ? folder.name : '';

      const store = readStore();
      store.importedMap[item.id] = { sha256: item.sha256 || '', importedAt: new Date().toISOString() };
      writeStore({ importedMap: store.importedMap });

      if (item.kind === 'quiz') {
        if (typeof bridge.ingestToFolder === 'function') {
          await bridge.ingestToFolder(fileObj, folderName);
        } else {
          if (folderName && typeof bridge.nFolderEnsure === 'function') bridge.nFolderEnsure(folderName);
          await bridge.ingest([fileObj]);
        }
        close();
      } else {
        if (typeof bridge.importNoteToFolder === 'function') {
          bridge.importNoteToFolder(fileObj, folderName);
        } else {
          if (folderName && typeof bridge.nFolderEnsure === 'function') bridge.nFolderEnsure(folderName);
          bridge.nImport([fileObj]);
        }
        close();
      }
    } catch (err) {
      state.downloadStatus = {
        type: 'err',
        text: err && err.name === 'AbortError'
          ? 'Tải file quá thời gian chờ. Vui lòng thử lại.'
          : (err && err.message ? err.message : 'Không thể tải file.')
      };
    } finally {
      state.downloadingId = '';
      if (state.isOpen) renderModal();
    }
  }

  /* ===== UPLOAD & VALIDATION ===== */
  async function handleFileSelected(file) {
    if (!file) return;
    state.uploadStatus = 'validating';
    state.uploadMessage = '';
    state.uploadMessageType = '';
    renderModal();

    try {
      const limits = publicUploadLimits();
      const nameCheck = sanitizeFileName(file.name);
      if (!nameCheck.ok) {
        state.uploadFile = {
          rawName: file.name,
          fileName: file.name,
          kind: '',
          content: '',
          sizeBytes: file.size || 0,
          valid: false,
          error: nameCheck.message,
          count: 0
        };
        state.uploadStatus = getCooldownRemainingSec() > 0 ? 'cooldown' : 'error';
        renderModal();
        return;
      }

      const rawText = await file.text();
      const content = normalizeContent(rawText);
      const sizeBytes = utf8Bytes(content);
      let valid = true;
      let error = '';
      let count = 0;

      if (sizeBytes <= 0) {
        valid = false;
        error = 'File đang rỗng.';
      } else if (sizeBytes > limits.maxBytes) {
        valid = false;
        error = 'File vượt giới hạn ' + fmtBytes(limits.maxBytes) + ' (' + sizeBytes.toLocaleString('vi-VN') + ' bytes UTF-8).';
      } else {
        const check = validateContent(content, nameCheck.kind);
        valid = check.ok;
        error = check.ok ? '' : check.message;
        count = check.count || 0;
      }

      state.uploadFile = {
        rawName: file.name,
        fileName: nameCheck.fileName,
        kind: nameCheck.kind,
        content,
        sizeBytes,
        valid,
        error,
        count
      };
      state.uploadStatus = getCooldownRemainingSec() > 0 ? 'cooldown' : (valid ? 'idle' : 'error');
    } catch {
      state.uploadFile = null;
      state.uploadStatus = 'error';
      state.uploadMessage = 'Không thể đọc file đã chọn.';
      state.uploadMessageType = 'err';
    }
    renderModal();
  }

  async function submitUpload() {
    if (!isConfigured()) {
      state.uploadStatus = 'error';
      state.uploadMessage = 'Chưa cấu hình CLOUD_API_BASE trong cloud-repo.js.';
      state.uploadMessageType = 'err';
      renderModal();
      return;
    }

    const rem = getCooldownRemainingSec();
    if (rem > 0) {
      state.uploadStatus = 'cooldown';
      startCooldownTicker();
      renderModal();
      return;
    }

    const limits = publicUploadLimits();
    if (!state.uploadFolderSlug) {
      state.uploadStatus = 'error';
      state.uploadMessage = 'Hãy chọn môn học trước khi gửi.';
      state.uploadMessageType = 'err';
      renderModal();
      return;
    }
    if (!state.uploadFile || !state.uploadFile.valid) {
      state.uploadStatus = 'error';
      state.uploadMessage = (state.uploadFile && state.uploadFile.error) || 'Hãy chọn file .json hoặc .md hợp lệ.';
      state.uploadMessageType = 'err';
      renderModal();
      return;
    }

    const noteClean = state.uploadNote.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
    if (noteClean.length > limits.maxNoteLen) {
      state.uploadStatus = 'error';
      state.uploadMessage = 'Ghi chú vượt quá ' + limits.maxNoteLen + ' ký tự.';
      state.uploadMessageType = 'err';
      renderModal();
      return;
    }

    if (!tsToken) return;
    const token = tsToken; // lấy trước khi modal vẽ lại
    state.uploadStatus = 'uploading';
    state.uploadMessage = '';
    state.uploadMessageType = '';
    renderModal();

    try {
      const res = await fetchWithTimeout(
        apiBase() + '/upload?' + new URLSearchParams({
          folderSlug: state.uploadFolderSlug,
          fileName: state.uploadFile.fileName,
          note: noteClean,
          token: token
        }),
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: state.uploadFile.content
        },
        UPLOAD_TIMEOUT_MS
      );

      const rawText = await res.text();
      let body = null;
      try { body = JSON.parse(rawText); } catch {}

      if (!res.ok || !body || body.ok !== true) {
        const err = body && body.error ? body.error : null;
        const retry = err && Number(err.retryAfterSec) > 0 ? Number(err.retryAfterSec) : 3;
        setCooldownSec(retry);
        state.uploadStatus = 'cooldown';
        state.uploadMessage = (err && err.message) || ('Gửi thất bại (HTTP ' + res.status + ').');
        state.uploadMessageType = 'err';
        renderModal();
        return;
      }

      const cd = Number(body.data && body.data.cooldownSec) > 0
        ? Number(body.data.cooldownSec)
        : limits.cooldownSec;
      setCooldownSec(cd);

      const uploadedMode = body.data && body.data.mode === 'community' ? 'community' : 'pending';
      state.uploadStatus = 'cooldown';
      state.uploadMessage = uploadedMode === 'community'
        ? 'Đã đăng file "' + body.data.fileName + '" lên Kho Cộng đồng!'
        : 'Đã gửi file "' + body.data.fileName + '" vào hàng chờ duyệt. Cảm ơn bạn đã đóng góp!';
      state.uploadMessageType = 'ok';
      state.uploadFile = null;
      state.uploadNote = '';
      if (uploadedMode === 'community') {
        loadCatalog(true);
      } else {
        renderModal();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        setCooldownSec(TIMEOUT_LOCK_SEC);
        state.uploadStatus = 'cooldown';
        state.uploadMessage =
          'Đã quá 5 phút nhưng chưa nhận được phản hồi xác nhận từ máy chủ. File có thể vẫn đang được xử lý — nút gửi đã tạm khóa 10 giây để tránh gửi trùng.';
        state.uploadMessageType = 'warn';
      } else {
        state.uploadStatus = 'error';
        state.uploadMessage = (err && err.message) || 'Lỗi mạng khi gửi đóng góp.';
        state.uploadMessageType = 'err';
      }
      renderModal();
    }
  }

  /* ===== TURNSTILE ===== */
  let tsToken = '';
  let tsWidget = null;

  function loadTurnstile() {
    if (document.getElementById('cfTurnstileJs')) return;
    const s = document.createElement('script');
    s.id = 'cfTurnstileJs';
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.onload = function () { mountTurnstile(); };
    s.onerror = function () { s.remove(); };
    document.head.appendChild(s);
  }

  // Modal được vẽ lại bằng innerHTML nên phải gỡ widget cũ và tạo lại
  function mountTurnstile() {
    if (tsWidget !== null && window.turnstile) window.turnstile.remove(tsWidget);
    tsWidget = null;
    tsToken = '';
    const box = document.getElementById('cloudTurnstile');
    if (!box) return;
    if (!window.turnstile) { loadTurnstile(); return; }
    const set = function (t) { tsToken = t || ''; updateUploadControls(); };
    tsWidget = window.turnstile.render(box, {
      sitekey: TURNSTILE_SITE_KEY,
      theme: 'auto',
      callback: set,
      'expired-callback': function () { set(''); },
      'error-callback': function () { set(''); }
    });
    updateUploadControls();
  }

  /* ===== RENDERING ===== */
  function open(tab) {
    const bridge = app();
    if (!bridge || typeof bridge.openModal !== 'function') return;
    state.isOpen = true;
    state.tab = tab === 'upload' ? 'upload' : 'download';
    state.confirmItem = null;
    state.downloadStatus = null;

    if (getCooldownRemainingSec() > 0) {
      state.uploadStatus = 'cooldown';
    } else if (state.uploadStatus === 'cooldown') {
      state.uploadStatus = 'idle';
    }

    bridge.openModal('<div class="cloud-modal" id="cloudModalRoot"></div>');
    const root = document.getElementById('cloudModalRoot');
    if (root) {
      const shade = root.closest('.scrim2');
      if (shade) {
        shade.addEventListener('click', function (e) {
          if (e.target === shade) close();
        });
      }
    }

    startCooldownTicker();
    renderModal();
    loadCatalog(false);
  }

  function close() {
    state.isOpen = false;
    state.confirmItem = null;
    stopCooldownTicker();
    const bridge = app();
    if (bridge && typeof bridge.closeModal === 'function') bridge.closeModal();
  }

  function renderModal() {
    const root = document.getElementById('cloudModalRoot');
    if (!root) {
      state.isOpen = false;
      stopCooldownTicker();
      return;
    }

    const revText = state.catalog && state.catalog.revision != null
      ? 'Rev #' + esc(state.catalog.revision)
      : '';

    const bodyHTML = state.tab === 'download' ? renderDownloadTab() : renderUploadTab();
    root.innerHTML =
      '<div class="cloud-head">' +
        '<h2><i class="ph ph-cloud" aria-hidden="true"></i> Kho đám mây</h2>' +
        '<span class="cloud-sub">' + revText + '</span>' +
        '<button type="button" class="cloud-close" id="cloudCloseBtn" aria-label="Đóng">×</button>' +
      '</div>' +
      '<div class="cloud-tabs" role="tablist" aria-label="Chế độ kho đám mây">' +
        '<button type="button" class="cloud-tab" role="tab" data-ctab="download" aria-selected="' + (state.tab === 'download') + '">Tải về</button>' +
        '<button type="button" class="cloud-tab" role="tab" data-ctab="upload" aria-selected="' + (state.tab === 'upload') + '">Đóng góp</button>' +
      '</div>' +
      '<div class="cloud-body" id="cloudBody">' + bodyHTML + '</div>';

    bindModalEvents(root);
  }

  function renderDownloadTab() {
    let html = '';

    if (state.schemaMismatch) {
      return '<div class="cloud-banner err">Phiên bản dữ liệu kho đám mây đã thay đổi (cần v' +
        esc(state.schemaMismatch.expected) + ', nhận v' + esc(state.schemaMismatch.got) +
        '). Vui lòng tải lại (Ctrl+F5) trang web để cập nhật phiên bản mới.</div>' +
        '<div class="cloud-confirm-actions"><button type="button" class="btn primary" id="cloudReloadApp">Tải lại trang</button></div>';
    }

    if (state.catalogWarning) {
      html += '<div class="cloud-banner warn">' + esc(state.catalogWarning) + '</div>';
    }

    if (state.downloadStatus) {
      const ds = state.downloadStatus;
      html += '<div class="cloud-banner ' + esc(ds.type) + '"><div>' + esc(ds.text);
      if (ds.directUrl && DRIVE_DIRECT_RE.test(ds.directUrl)) {
        html += ' <a class="cloud-direct-link" href="' + esc(ds.directUrl) + '" target="_blank" rel="noopener noreferrer">Tải trực tiếp →</a>';
      }
      html += '</div></div>';
    }

    if (state.confirmItem) {
      const cf = state.confirmItem.folder;
      const ci = state.confirmItem.item;
      html += '<div class="cloud-confirm-card">' +
        '<h3>Xác nhận tải file cộng đồng chưa kiểm duyệt</h3>' +
        '<div class="cloud-confirm-meta">' +
          '<div><b>Tên file:</b> ' + esc(ci.name) + '</div>' +
          '<div><b>Môn học:</b> ' + esc(cf ? cf.name : '') + '</div>' +
          '<div><b>Dung lượng:</b> ' + esc(fmtBytes(ci.sizeBytes)) + '</div>' +
          (ci.note ? '<div><b>Ghi chú:</b> ' + esc(ci.note) + '</div>' : '') +
        '</div>' +
        '<div class="cloud-confirm-actions">' +
          '<button type="button" class="btn" id="cloudConfirmNo">Hủy</button>' +
          '<button type="button" class="btn primary" id="cloudConfirmYes">Vẫn tải về</button>' +
        '</div>' +
      '</div>';
    }

    html += '<div class="cloud-controls">' +
      '<input type="search" class="cloud-search" id="cloudSearch" placeholder="Tìm theo tên file hoặc ghi chú…" value="' + esc(state.search) + '" aria-label="Tìm kiếm tài liệu">' +
      '<label class="cloud-trust-toggle"><input type="checkbox" id="cloudOnlyTrusted"' + (state.onlyTrusted ? ' checked' : '') + '> Chỉ hiện Uy tín</label>' +
      '<button type="button" class="btn" id="cloudRefreshBtn"' + (state.loadingCatalog ? ' disabled' : '') + '>Làm mới</button>' +
    '</div>';

    const folders = state.catalog && Array.isArray(state.catalog.folders) ? state.catalog.folders : [];
    if (folders.length) {
      html += '<div class="cloud-chips">' +
        '<button type="button" class="cloud-chip" data-cslug="*" aria-pressed="' + (state.selectedSlug === '*') + '">Tất cả</button>' +
        folders.map(function (f) {
          return '<button type="button" class="cloud-chip" data-cslug="' + esc(f.slug) + '" aria-pressed="' + (state.selectedSlug === f.slug) + '">' + esc(f.name) + '</button>';
        }).join('') +
      '</div>';
    }

    html += '<div id="cloudListWrap">' + renderDownloadListHTML() + '</div>';
    return html;
  }

  function renderDownloadListHTML() {
    const folders = state.catalog && Array.isArray(state.catalog.folders) ? state.catalog.folders : [];
    if (state.loadingCatalog && !state.catalog) {
      return '<div class="cloud-empty">Đang tải danh mục từ kho đám mây…</div>';
    }

    const q = fold(state.search.trim());
    const importedMap = readStore().importedMap;
    const rows = [];

    folders.forEach(function (folder) {
      if (state.selectedSlug !== '*' && folder.slug !== state.selectedSlug) return;
      (folder.files || []).forEach(function (item) {
        if (state.onlyTrusted && !item.trusted) return;
        if (q) {
          const hay = fold((item.name || '') + ' ' + (item.note || '') + ' ' + (folder.name || ''));
          if (hay.indexOf(q) < 0) return;
        }
        rows.push({ folder, item });
      });
    });

    if (!rows.length) {
      const msg = !state.catalog
        ? 'Chưa có dữ liệu danh mục để hiển thị.'
        : 'Không tìm thấy file phù hợp với bộ lọc hiện tại.';
      return '<div class="cloud-empty">' + esc(msg) + '</div>';
    }

    return '<div class="cloud-list">' + rows.map(function (row) {
      const folder = row.folder;
      const item = row.item;
      const local = importedMap[item.id];
      const hasSame = local && local.sha256 === item.sha256;
      const hasUpdate = local && local.sha256 && local.sha256 !== item.sha256;
      const busy = state.downloadingId === item.id;
      const btnLabel = busy ? 'Đang tải…' : (local ? 'Tải lại' : 'Tải về');

      return '<div class="cloud-item">' +
        '<div class="cloud-item-main">' +
          '<div class="cloud-item-title">' + esc(item.name) + '</div>' +
          '<div class="cloud-badges">' +
            '<span class="cloud-badge">' + esc(folder.name) + '</span>' +
            '<span class="cloud-badge ' + (item.kind === 'quiz' ? 'quiz' : 'note') + '">' + (item.kind === 'quiz' ? 'Đề' : 'Ghi chép') + '</span>' +
            '<span class="cloud-badge">' + esc(fmtBytes(item.sizeBytes)) + '</span>' +
            (item.trusted
              ? '<span class="cloud-badge trusted">Uy tín</span>'
              : '<span class="cloud-badge community">Cộng đồng · Chưa kiểm duyệt</span>') +
            (hasSame ? '<span class="cloud-badge imported">Đã tải</span>' : '') +
            (hasUpdate ? '<span class="cloud-badge update">Cập nhật mới</span>' : '') +
          '</div>' +
          (item.note ? '<div class="cloud-item-note">' + esc(item.note) + '</div>' : '') +
        '</div>' +
        '<div class="cloud-item-side">' +
          '<button type="button" class="btn ' + (local ? '' : 'primary') + '" data-cdl="' + esc(item.id) + '" data-cfolder="' + esc(folder.slug) + '"' + (state.downloadingId ? ' disabled' : '') + '>' + esc(btnLabel) + '</button>' +
        '</div>' +
      '</div>';
    }).join('') + '</div>';
  }

  function renderUploadTab() {
    if (state.schemaMismatch) {
      return '<div class="cloud-banner err">Phiên bản dữ liệu kho đám mây đã thay đổi. Vui lòng tải lại trang web trước khi đóng góp.</div>';
    }

    const limits = publicUploadLimits();
    const folders = (state.catalog && Array.isArray(state.catalog.folders) ? state.catalog.folders : [])
      .filter(function (f) { return f && f.allowPublicUpload === true; });
    const modeLabel = limits.mode === 'community' ? 'Cộng đồng (hiển thị ngay)' : 'Chờ duyệt (chủ kho duyệt trước khi công khai)';

    let html = '<div class="cloud-banner"><div>Chế độ duyệt hiện tại: <b>' + esc(modeLabel) + '</b> · Tối đa <b>' + esc(fmtBytes(limits.maxBytes)) + '</b> UTF-8 · Chỉ nhận <code>.json</code> (JSON thuần) hoặc <code>.md</code>.</div></div>';

    if (state.uploadMessage) {
      html += '<div class="cloud-banner ' + esc(state.uploadMessageType || 'warn') + '">' + esc(state.uploadMessage) + '</div>';
    }

    if (!folders.length) {
      return html + '<div class="cloud-empty">Hiện chưa có môn học nào mở đóng góp công khai.</div>';
    }

    html += '<div class="cloud-field">' +
      '<label for="cloudUpFolder">Môn học</label>' +
      '<select id="cloudUpFolder" class="cloud-select">' +
        folders.map(function (f) {
          return '<option value="' + esc(f.slug) + '"' + (f.slug === state.uploadFolderSlug ? ' selected' : '') + '>' + esc(f.name) + '</option>';
        }).join('') +
      '</select>' +
    '</div>';

    html += '<div class="cloud-field">' +
      '<label>Tệp đóng góp (.json hoặc .md)</label>' +
      '<div class="cloud-dropzone" id="cloudDropzone" tabindex="0" role="button">' +
        '<b>Kéo thả file vào đây hoặc bấm để chọn</b>' +
        '<small>Kiểm tra chuẩn cấu trúc đề thi và đo dung lượng UTF-8 thực tế trước khi gửi</small>' +
      '</div>' +
      '<input type="file" id="cloudFileInput" accept=".json,.md" hidden>' +
    '</div>';

    if (state.uploadFile) {
      const uf = state.uploadFile;
      html += '<div class="cloud-file-summary">' +
        '<div><b>' + esc(uf.fileName) + '</b> · ' + esc(fmtBytes(uf.sizeBytes)) +
          (uf.kind === 'quiz' && uf.valid ? ' · ' + uf.count + ' câu hỏi' : '') +
        '</div>' +
        '<button type="button" class="btn" id="cloudClearFile">Bỏ chọn</button>' +
      '</div>';
      if (!uf.valid) {
        html += '<div class="cloud-banner err">' + esc(uf.error) + '</div>';
      }
    }

    const noteLen = state.uploadNote.length;
    html += '<div class="cloud-field">' +
      '<label for="cloudUpNote"><span>Ghi chú (tùy chọn)</span><span class="cloud-counter' + (noteLen > limits.maxNoteLen ? ' over' : '') + '" id="cloudNoteCounter">' + noteLen + ' / ' + limits.maxNoteLen + '</span></label>' +
      '<textarea id="cloudUpNote" class="cloud-textarea" maxlength="' + (limits.maxNoteLen + 40) + '" placeholder="Ví dụ: Đề giữa kỳ HK1 2025, có giải thích…">' + esc(state.uploadNote) + '</textarea>' +
    '</div>';

    const rem = getCooldownRemainingSec();
    const disabled = state.uploadStatus === 'uploading' || state.uploadStatus === 'validating' || rem > 0 || !tsToken || !state.uploadFile || !state.uploadFile.valid || noteLen > limits.maxNoteLen;
    const btnText = state.uploadStatus === 'uploading'
      ? 'Đang gửi lên máy chủ…'
      : (rem > 0 ? 'Vui lòng chờ (' + rem + 's)' : 'Gửi đóng góp');

    html += '<div id="cloudTurnstile" style="margin:8px 0;min-height:65px"></div>';

    html += '<div class="cloud-confirm-actions">' +
      '<button type="button" class="btn primary" id="cloudUploadSubmit"' + (disabled ? ' disabled' : '') + '>' + esc(btnText) + '</button>' +
    '</div>';

    return html;
  }

  function updateUploadControls() {
    const btn = document.getElementById('cloudUploadSubmit');
    if (!btn) return;
    const limits = publicUploadLimits();
    const rem = getCooldownRemainingSec();
    const noteLen = state.uploadNote.length;
    const disabled = state.uploadStatus === 'uploading' || state.uploadStatus === 'validating' || rem > 0 || !tsToken || !state.uploadFile || !state.uploadFile.valid || noteLen > limits.maxNoteLen;
    btn.disabled = disabled;
    btn.textContent = state.uploadStatus === 'uploading'
      ? 'Đang gửi lên máy chủ…'
      : (rem > 0 ? 'Vui lòng chờ (' + rem + 's)' : 'Gửi đóng góp');
  }

  function bindDownloadButtons(container) {
    container.querySelectorAll('[data-cdl]').forEach(function (btn) {
      btn.onclick = function () {
        const fid = btn.getAttribute('data-cdl');
        const slug = btn.getAttribute('data-cfolder');
        const folder = (state.catalog && state.catalog.folders || []).find(function (f) { return f.slug === slug; });
        const item = folder && (folder.files || []).find(function (x) { return x.id === fid; });
        if (folder && item) requestDownload(folder, item);
      };
    });
  }

  function bindModalEvents(root) {
    const closeBtn = root.querySelector('#cloudCloseBtn');
    if (closeBtn) closeBtn.onclick = close;

    root.querySelectorAll('[data-ctab]').forEach(function (btn) {
      btn.onclick = function () {
        state.tab = btn.getAttribute('data-ctab');
        state.confirmItem = null;
        renderModal();
      };
    });

    const reloadBtn = root.querySelector('#cloudReloadApp');
    if (reloadBtn) reloadBtn.onclick = function () { location.reload(); };

    // Download tab bindings
    const searchEl = root.querySelector('#cloudSearch');
    if (searchEl) {
      searchEl.oninput = function () {
        state.search = searchEl.value;
        const wrap = document.getElementById('cloudListWrap');
        if (wrap) {
          wrap.innerHTML = renderDownloadListHTML();
          bindDownloadButtons(wrap);
        }
      };
    }

    const trustEl = root.querySelector('#cloudOnlyTrusted');
    if (trustEl) {
      trustEl.onchange = function () {
        state.onlyTrusted = trustEl.checked;
        renderModal();
      };
    }

    const refreshBtn = root.querySelector('#cloudRefreshBtn');
    if (refreshBtn) refreshBtn.onclick = function () { loadCatalog(true); };

    root.querySelectorAll('[data-cslug]').forEach(function (chip) {
      chip.onclick = function () {
        state.selectedSlug = chip.getAttribute('data-cslug');
        renderModal();
      };
    });

    bindDownloadButtons(root);

    const confirmNo = root.querySelector('#cloudConfirmNo');
    if (confirmNo) confirmNo.onclick = function () { state.confirmItem = null; renderModal(); };
    const confirmYes = root.querySelector('#cloudConfirmYes');
    if (confirmYes) {
      confirmYes.onclick = function () {
        if (state.confirmItem) executeDownload(state.confirmItem.folder, state.confirmItem.item);
      };
    }

    // Upload tab bindings
    const folderSel = root.querySelector('#cloudUpFolder');
    if (folderSel) folderSel.onchange = function () { state.uploadFolderSlug = folderSel.value; };

    const drop = root.querySelector('#cloudDropzone');
    const fileInput = root.querySelector('#cloudFileInput');
    if (drop && fileInput) {
      drop.onclick = function () { fileInput.click(); };
      drop.onkeydown = function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
      };
      drop.ondragover = function (e) { e.preventDefault(); drop.classList.add('over'); };
      drop.ondragleave = function () { drop.classList.remove('over'); };
      drop.ondrop = function (e) {
        e.preventDefault();
        drop.classList.remove('over');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
          handleFileSelected(e.dataTransfer.files[0]);
        }
      };
      fileInput.onchange = function (e) {
        if (e.target.files && e.target.files[0]) handleFileSelected(e.target.files[0]);
        e.target.value = '';
      };
    }

    const clearBtn = root.querySelector('#cloudClearFile');
    if (clearBtn) {
      clearBtn.onclick = function () {
        state.uploadFile = null;
        state.uploadMessage = '';
        if (state.uploadStatus !== 'cooldown') state.uploadStatus = 'idle';
        renderModal();
      };
    }

    const noteEl = root.querySelector('#cloudUpNote');
    if (noteEl) {
      noteEl.oninput = function () {
        state.uploadNote = noteEl.value;
        const limits = publicUploadLimits();
        const cnt = document.getElementById('cloudNoteCounter');
        if (cnt) {
          cnt.textContent = state.uploadNote.length + ' / ' + limits.maxNoteLen;
          cnt.classList.toggle('over', state.uploadNote.length > limits.maxNoteLen);
        }
        updateUploadControls();
      };
    }

    const submitBtn = root.querySelector('#cloudUploadSubmit');
    if (submitBtn) submitBtn.onclick = submitUpload;
    mountTurnstile();
  }

  window.KMACloud = {
    open,
    close
  };
})();
