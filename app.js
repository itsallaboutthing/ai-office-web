(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = String(cfg.RELAY_URL || "").replace(/\/+$/, "");
  const GOOGLE_CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || "");

  const TOKEN_KEY = "ai_office_session_token";
  const EMAIL_KEY = "ai_office_user_email";
  const MODE_KEY = "ai_office_room_mode";
  const MEETING_MODE_KEY = "ai_office_meeting_mode";
  const TURNS_KEY = "ai_office_room_turns";
  const ROOM_KEY = "ai_office_current_room";

  const TURNS_PRESETS = {
    "2way": { options: [2, 4, 6], defaultTurns: 4 },
    "3way": { options: [3, 6, 9], defaultTurns: 6 },
  };

  const ATTACH_EXTS = [".txt", ".md", ".csv", ".json", ".pdf", ".docx", ".xlsx"];
  const ATTACH_ACCEPT = ATTACH_EXTS.join(",");
  const MAX_ATTACH_BYTES = 5 * 1024 * 1024;
  const MAX_ATTACH_FILES = 5;
  const MAX_MESSAGE_CHARS = 85000; // 서버 SendRequest.message 상한과 동일
  const DEFAULT_ATTACH_PROMPT = "첨부한 문서를 검토해 줘.";

  const AGENT_INFO = {
    "agent-room": { name: "메타 뮤즈", short: "뮤", cls: "agent-room" },
    pickle: { name: "피클AI", short: "피", cls: "pickle" },
    gemini: { name: "제미나이", short: "제", cls: "gemini" },
  };

  let directTarget = "agent-room";
  let roomMode = sessionStorage.getItem(MODE_KEY) || "meeting";
  let roomMeetingMode = sessionStorage.getItem(MEETING_MODE_KEY) || "2way";
  if (!TURNS_PRESETS[roomMeetingMode]) roomMeetingMode = "2way";
  let roomTurns = Number(
    sessionStorage.getItem(TURNS_KEY) || String(TURNS_PRESETS[roomMeetingMode].defaultTurns)
  );
  if (!TURNS_PRESETS[roomMeetingMode].options.includes(roomTurns)) {
    roomTurns = TURNS_PRESETS[roomMeetingMode].defaultTurns;
  }

  let directTimer = null;
  let roomTimer = null;

  // 멀티 방 상태
  let rooms = [];
  let currentRoomId = sessionStorage.getItem(ROOM_KEY) || "";
  let roomSearchQuery = "";
  const reportStore = Object.create(null);
  const meetingExportStore = Object.create(null);
  let lastRoomSignature = "";
  let lastDirectSignature = "";
  let lastRoomItems = [];
  let statusTicker = null;
  let defaultRoomId = "";

  // 첨부 상태(탭별 최대 5개까지 누적, 파일 객체는 전송 전까지 메모리에만 둔다)
  const attachments = { direct: [], room: [] };
  const busy = { direct: false, room: false };

  const $ = (id) => document.getElementById(id);

  function getToken() {
    return sessionStorage.getItem(TOKEN_KEY) || "";
  }

  function clearReportStores() {
    Object.keys(reportStore).forEach((k) => delete reportStore[k]);
    Object.keys(meetingExportStore).forEach((k) => delete meetingExportStore[k]);
  }

  function initGoogleSignIn() {
    const wrap = $("g_id_signin");
    if (!wrap) return;
    if (window.google && window.google.accounts && GOOGLE_CLIENT_ID) {
      wrap.innerHTML = "";
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: window.handleGoogleCredential,
      });
      window.google.accounts.id.renderButton(wrap, {
        theme: "outline",
        size: "large",
        width: 260,
      });
    }
  }

  function logout(msg) {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
    clearInterval(directTimer);
    clearInterval(roomTimer);
    clearInterval(statusTicker);
    clearReportStores();
    lastRoomSignature = "";
    lastDirectSignature = "";
    lastRoomItems = [];
    $("app-screen").classList.add("hidden");
    $("login-screen").classList.remove("hidden");
    initGoogleSignIn();
    if (msg) {
      $("login-error").textContent = msg;
      $("login-error").classList.remove("hidden");
    }
  }

  async function readError(res) {
    try {
      const data = await res.json();
      const detail = data && data.detail;
      if (typeof detail === "string") return detail;
      if (detail) return JSON.stringify(detail);
    } catch (_) {}
    return `HTTP ${res.status}`;
  }

  async function api(path, opts = {}) {
    const token = getToken();
    const headers = Object.assign(
      { "Content-Type": "application/json" },
      opts.headers || {},
      token ? { Authorization: `Bearer ${token}` } : {}
    );
    const res = await fetch(`${RELAY_URL}${path}`, Object.assign({}, opts, { headers }));
    if (res.status === 401) {
      logout("세션이 만료되었거나 인증이 필요합니다. 다시 로그인해 주세요.");
      throw new Error("Unauthorized");
    }
    if (!res.ok) throw new Error(await readError(res));
    return res.json();
  }

  async function uploadFile(file) {
    const token = getToken();
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch(`${RELAY_URL}/api/upload`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    });
    if (res.status === 401) {
      logout("세션이 만료되었거나 인증이 필요합니다. 다시 로그인해 주세요.");
      throw new Error("Unauthorized");
    }
    if (!res.ok) throw new Error(await readError(res));
    return res.json();
  }

  function escapeText(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    return div.innerHTML;
  }

  function escapeAttr(str) {
    return escapeText(str).replace(/"/g, "&quot;");
  }

  function formatBytes(n) {
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)}MB`;
    if (n >= 1024) return `${Math.round(n / 1024)}KB`;
    return `${n}B`;
  }

  function extOf(name) {
    const m = String(name || "").toLowerCase().match(/(\.[a-z0-9]+)$/);
    return m ? m[1] : "";
  }

  // ---------- 첨부 파일(다중, 최대 5개) ----------
  function validateAttachment(file) {
    if (!file) return "파일을 선택하지 못했습니다.";
    const ext = extOf(file.name);
    if (!ATTACH_EXTS.includes(ext)) {
      return `${ext || "확장자 없음"} 형식은 첨부할 수 없습니다. (${ATTACH_EXTS.join(", ")})`;
    }
    if (file.size > MAX_ATTACH_BYTES) {
      return `파일이 5MB를 넘습니다. (${formatBytes(file.size)})`;
    }
    if (file.size === 0) return "빈 파일은 첨부할 수 없습니다.";
    return "";
  }

  function setAttachError(scope, message) {
    const box = $(`${scope}-attach-error`);
    if (!box) return;
    box.textContent = message || "";
    box.classList.toggle("hidden", !message);
  }

  function setAttachProgress(scope, message) {
    const box = $(`${scope}-attach-progress`);
    if (!box) return;
    box.textContent = message || "";
    box.classList.toggle("hidden", !message);
  }

  // 파일별 칩(📎 이름 용량 ×)을 나열한다. ×는 해당 인덱스 파일만 제거한다.
  function renderAttachBadge(scope) {
    const box = $(`${scope}-attach-badge`);
    const files = attachments[scope];
    if (!box) return;
    if (!files.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML =
      files
        .map(
          (file, index) =>
            `<span class="attach-chip" title="${escapeAttr(file.name)}">` +
            `<span class="attach-name">📎 ${escapeText(file.name)}</span>` +
            `<span class="attach-size">${formatBytes(file.size)}</span>` +
            `<button type="button" class="attach-remove" data-remove-attach="${index}" ` +
            `aria-label="${escapeAttr(file.name)} 첨부 삭제">×</button>` +
            `</span>`
        )
        .join("") + `<span class="attach-count">${files.length}/${MAX_ATTACH_FILES}</span>`;
    box.querySelectorAll("[data-remove-attach]").forEach((btn) => {
      btn.addEventListener("click", () => removeAttachment(scope, Number(btn.dataset.removeAttach)));
    });
  }

  function removeAttachment(scope, index) {
    const files = attachments[scope];
    if (!Number.isInteger(index) || index < 0 || index >= files.length) return;
    files.splice(index, 1);
    setAttachError(scope, "");
    renderAttachBadge(scope);
  }

  function clearAttachment(scope) {
    attachments[scope].length = 0;
    const input = $(`${scope}-file-input`);
    if (input) input.value = "";
    setAttachProgress(scope, "");
    renderAttachBadge(scope);
  }

  // 선택된 파일들을 기존 목록에 누적한다(최대 5개, 중복·형식·용량·빈 파일 검증).
  function addAttachments(scope, fileList) {
    const files = attachments[scope];
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;
    setAttachError(scope, "");
    const notes = [];
    let blocked = 0;
    for (const file of incoming) {
      if (files.length >= MAX_ATTACH_FILES) {
        // 5개를 넘는 파일은 추가하지 않고 차단한다.
        blocked += 1;
        continue;
      }
      const error = validateAttachment(file);
      if (error) {
        notes.push(`${file && file.name ? file.name + ": " : ""}${error}`);
        continue;
      }
      const duplicate = files.some((f) => f.name === file.name && f.size === file.size);
      if (duplicate) {
        notes.push(`${file.name}은(는) 이미 첨부되어 건너뛰었습니다.`);
        continue;
      }
      files.push(file);
    }
    if (blocked) {
      notes.push(
        `첨부는 최대 ${MAX_ATTACH_FILES}개까지입니다. ${blocked}개는 추가하지 못했습니다.`
      );
    }
    renderAttachBadge(scope);
    if (notes.length) setAttachError(scope, notes.join(" "));
  }

  function bindAttachment(scope) {
    const btn = $(`${scope}-attach-btn`);
    const input = $(`${scope}-file-input`);
    if (!btn || !input) return;
    input.setAttribute("accept", ATTACH_ACCEPT);
    input.setAttribute("multiple", "");
    btn.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      addAttachments(scope, input.files);
      // 같은 파일을 다시 고르거나 다른 폴더의 파일을 이어 붙일 수 있도록 초기화
      input.value = "";
    });
  }

  // 첨부한 모든 파일을 /api/upload로 추출한 뒤 하나의 메시지로 합친다.
  // 한 파일이라도 실패하면 예외를 던져 전송을 중단한다(첨부 목록은 유지).
  async function buildOutgoingMessage(scope, question) {
    const files = attachments[scope].slice();
    const text = String(question || "").trim();
    if (!files.length) {
      if (!text) throw new Error("메시지를 입력하거나 파일을 첨부해 주세요.");
      return { message: text, truncated: false };
    }
    const header = text || DEFAULT_ATTACH_PROMPT;
    const blocks = [];
    let truncated = false;
    try {
      for (let i = 0; i < files.length; i += 1) {
        setAttachProgress(
          scope,
          files.length > 1
            ? `📎 ${i + 1}/${files.length} 업로드 중… (${files[i].name})`
            : `📎 업로드 중… (${files[i].name})`
        );
        const data = await uploadFile(files[i]);
        const extracted = String(data.text || "");
        const filename = String(data.filename || files[i].name);
        blocks.push(`[첨부 파일: ${filename}]\n${extracted}\n[첨부 파일 끝]`);
        if (data.truncated) truncated = true;
      }
    } finally {
      setAttachProgress(scope, "");
    }
    const message = `${header}\n\n${blocks.join("\n\n")}`;
    if (message.length > MAX_MESSAGE_CHARS) {
      throw new Error(
        `첨부 합본이 너무 깁니다. (${message.length.toLocaleString("ko-KR")}자 / 최대 ${MAX_MESSAGE_CHARS.toLocaleString("ko-KR")}자)`
      );
    }
    return { message, truncated };
  }

  function setBusy(scope, on) {
    busy[scope] = on;
    const btn = $(`${scope}-send-btn`);
    const attachBtn = $(`${scope}-attach-btn`);
    if (btn) btn.disabled = on;
    if (attachBtn) attachBtn.disabled = on;
  }

  // ---------- 메시지 렌더링(첨부 블록 접기/펼치기) ----------
  const ATTACH_BLOCK_RE = /\[첨부 파일:\s*([^\]\n]*)\]\r?\n?([\s\S]*?)\r?\n?\[첨부 파일 끝\]/g;

  function renderAttachBox(rawName, body) {
    const name = String(rawName || "").trim() || "첨부 파일";
    const text = String(body || "").replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    const noteMatch = text.match(/\[원문 총 ([\d,]+)자 중 앞 [\d,]+자만 첨부됨\]/);
    const note = noteMatch ? ` · 원문 ${noteMatch[1]}자 중 일부` : "";
    const count = `${text.length.toLocaleString("ko-KR")}자`;
    return (
      `<details class="attach-box">` +
      `<summary>📎 첨부 파일: ${escapeText(name)}<span class="attach-meta">${count}${escapeText(note)}</span></summary>` +
      `<div class="attach-body">${escapeText(text)}</div>` +
      `</details>`
    );
  }

  // 한 메시지에 [첨부 파일: ...] ... [첨부 파일 끝] 블록이 여러 개 있어도 전부 각각 <details>로 접어 렌더링한다.
  function renderMessageBody(raw) {
    const src = String(raw == null ? "" : raw);
    let out = "";
    let last = 0;
    ATTACH_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = ATTACH_BLOCK_RE.exec(src)) !== null) {
      out += escapeText(src.slice(last, match.index));
      out += renderAttachBox(match[1], match[2]);
      last = ATTACH_BLOCK_RE.lastIndex;
    }
    out += escapeText(src.slice(last));
    return out;
  }

  function stripTurnPrefix(text) {
    return String(text || "").replace(/^\[자동 회의 \d+\/\d+\]\s*/, "");
  }

  // ---------- Telegram 포맷 · 안전 Markdown 렌더러 · .md 다운로드 ----------
  const ROOM_COLORS = [
    "linear-gradient(135deg,#54a9eb,#3390ec)",
    "linear-gradient(135deg,#8b5cf6,#6d28d9)",
    "linear-gradient(135deg,#10b981,#059669)",
    "linear-gradient(135deg,#f59e0b,#d97706)",
    "linear-gradient(135deg,#ec4899,#db2777)",
    "linear-gradient(135deg,#06b6d4,#0891b2)",
  ];

  function roomAvatarStyle(roomId) {
    let h = 0;
    const s = String(roomId || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return ROOM_COLORS[h % ROOM_COLORS.length];
  }

  function roomInitial(name) {
    const t = String(name || "방").trim();
    return t ? t.charAt(0).toUpperCase() : "방";
  }

  function formatTimeHM(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  }

  function formatInlineMd(escaped) {
    let s = escaped;
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^\*])\*([^\*\n]+)\*/g, "$1<em>$2</em>");
    return s;
  }

  function renderMarkdown(raw) {
    const text = String(raw == null ? "" : raw).replace(/\r\n/g, "\n");
    const codeBlocks = [];
    const withPlaceholders = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code>${escapeText(code.replace(/\n$/, ""))}</code></pre>`);
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const lines = withPlaceholders.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      const cbMatch = trimmed.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
      if (cbMatch) {
        out.push(codeBlocks[Number(cbMatch[1])]);
        i++;
        continue;
      }

      if (!trimmed) {
        i++;
        continue;
      }

      // Horizontal rule
      if (/^([-*_]){3,}$/.test(trimmed)) {
        out.push("<hr />");
        i++;
        continue;
      }

      // Headings
      const hMatch = line.match(/^(#{1,5})\s+(.+)$/);
      if (hMatch) {
        const level = hMatch[1].length;
        out.push(`<h${level}>${formatInlineMd(escapeText(hMatch[2].trim()))}</h${level}>`);
        i++;
        continue;
      }

      // Markdown table
      if (
        trimmed.includes("|") &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
      ) {
        const splitRow = (r) =>
          r
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((c) => formatInlineMd(escapeText(c.trim())));
        const headers = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows
          .map((r) => `<tr>${headers.map((_, ci) => `<td>${r[ci] || ""}</td>`).join("")}</tr>`)
          .join("")}</tbody>`;
        out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }

      // Blockquote
      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(formatInlineMd(escapeText(lines[i].trim().replace(/^>\s?/, ""))));
          i++;
        }
        out.push(`<blockquote>${qLines.join("<br />")}</blockquote>`);
        continue;
      }

      // Unordered list
      if (/^[-*•]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInlineMd(escapeText(lines[i].trim().replace(/^[-*•]\s+/, "")))}</li>`);
          i++;
        }
        out.push(`<ul>${items.join("")}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInlineMd(escapeText(lines[i].trim().replace(/^\d+\.\s+/, "")))}</li>`);
          i++;
        }
        out.push(`<ol>${items.join("")}</ol>`);
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,5})\s+/.test(lines[i]) &&
        !/^([-*_]){3,}$/.test(lines[i].trim()) &&
        !/^[-*•]\s+/.test(lines[i].trim()) &&
        !/^\d+\.\s+/.test(lines[i].trim()) &&
        !/^>\s?/.test(lines[i].trim()) &&
        !/^\u0000CODEBLOCK_(\d+)\u0000$/.test(lines[i].trim())
      ) {
        pLines.push(formatInlineMd(escapeText(lines[i])));
        i++;
      }
      out.push(`<p>${pLines.join("<br />")}</p>`);
    }

    return out.join("");
  }

  function renderAgentBody(raw) {
    const src = String(raw == null ? "" : raw);
    let out = "";
    let last = 0;
    ATTACH_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = ATTACH_BLOCK_RE.exec(src)) !== null) {
      const seg = src.slice(last, match.index);
      if (seg.trim()) out += renderMarkdown(seg);
      out += renderAttachBox(match[1], match[2]);
      last = ATTACH_BLOCK_RE.lastIndex;
    }
    const tail = src.slice(last);
    if (tail.trim()) out += renderMarkdown(tail);
    return out || escapeText(src);
  }

  function isFinalReportItem(it) {
    if (!it) return false;
    if (it.is_final_report === true) return true;
    if (it.meeting_id && it.turn_index && it.max_turns && Number(it.turn_index) === Number(it.max_turns)) {
      if (it.meeting_mode === "2way") return it.source === "agent-room";
      return it.source === "gemini";
    }
    return false;
  }

  function downloadMarkdownReport(itemId) {
    const entry = reportStore[itemId];
    if (!entry) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
    const safeRoom = String(entry.roomName || "씽크룸").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 30);
    const filename = `${safeRoom}_씽크룸_최종보고서_${stamp}.md`;
    const blob = new Blob([entry.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copyMarkdownReport(itemId, btn) {
    const entry = reportStore[itemId];
    if (!entry) return;
    try {
      await navigator.clipboard.writeText(entry.markdown);
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = "복사됨 ✓";
        setTimeout(() => {
          btn.textContent = orig;
        }, 1500);
      }
    } catch (_) {}
  }

  function buildMeetingTranscriptMd(meetingId, items, roomName) {
    const turns = items
      .filter((x) => x.meeting_id === meetingId)
      .sort((a, b) => (Number(a.turn_index || 0) - Number(b.turn_index || 0)));
    if (!turns.length) return "";
    const first = turns[0];
    const topic = stripTurnPrefix(first.topic || first.message || "");
    const modeLabel =
      first.meeting_mode === "2way"
        ? "2인 자동 회의 (제미나이 · 메타 뮤즈)"
        : "3자 자동 회의 (메타 뮤즈 · 피클AI · 제미나이)";
    const lines = [
      `# ${roomName || "씽크룸"} · ${modeLabel} 전체 기록`,
      "",
      `- **일시**: ${first.created_at || ""}`,
      `- **회의 방식**: ${modeLabel}`,
      `- **총 턴 수**: ${first.max_turns || turns.length}턴`,
      "",
      "## 회의 주제 및 첨부 자료",
      "",
      topic,
      "",
    ];
    for (const t of turns) {
      const ag = AGENT_INFO[t.source] || AGENT_INFO["agent-room"];
      const suffix = isFinalReportItem(t) ? " (최종 결론 보고서)" : "";
      lines.push(`## ${t.turn_index || "?"}턴 · ${ag.name}${suffix}`);
      lines.push("");
      if (t.status === "done" && t.reply) {
        lines.push(t.reply);
      } else if (t.status === "cancelled") {
        lines.push("*(회의가 중단되었습니다)*");
      } else {
        lines.push("*(응답 대기 중)*");
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  function downloadMeetingMarkdown(meetingId) {
    const entry = meetingExportStore[meetingId];
    if (!entry) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
    const safeRoom = String(entry.roomName || "씽크룸").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 30);
    const filename = `${safeRoom}_회의전체_${stamp}.md`;
    const blob = new Blob([entry.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function itemsSignature(items, roomId) {
    return (
      String(roomId || "") +
      "::" +
      items
        .map((it) => `${it.id}|${it.status}|${(it.reply || "").length}|${it.replied_at || ""}|${it.cancelled_at || ""}`)
        .join(";")
    );
  }

  function formatElapsed(iso) {
    if (!iso) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 60) return `${diffSec}초 경과`;
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    return `${mins}분 ${secs}초 경과`;
  }

  function updateRoomStatusLine() {
    const statusEl = $("room-status");
    const cancelBtn = $("btn-cancel-meeting");
    if (!statusEl) return;
    const pending = lastRoomItems.find((it) => it.status === "pending");
    if (cancelBtn) cancelBtn.classList.toggle("hidden", !pending);
    if (pending) {
      const ag = AGENT_INFO[pending.source] || AGENT_INFO["agent-room"];
      const elapsed = formatElapsed(pending.created_at);
      const turnText = pending.meeting_id ? ` (${pending.turn_index}/${pending.max_turns}턴)` : "";
      statusEl.textContent = `${ag.name} 차례${turnText} · ${elapsed}`;
    } else {
      statusEl.textContent = "대기 중 · 모두 응답 완료";
    }
  }

  function newClientMsgId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  function smartScrollBottom(box, force = false) {
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    if (force || nearBottom) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function autoResizeTextarea(el) {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }

  // ---------- 다이렉트 탭 ----------
  function renderDirect(items, forceScroll = false) {
    const box = $("direct-list");
    const singles = items.filter((it) => !it.meeting_id);
    const sig = itemsSignature(singles, "direct");
    if (!forceScroll && sig === lastDirectSignature) return;
    lastDirectSignature = sig;
    if (!singles.length) {
      box.innerHTML = `<div class="relay-pill">아직 다이렉트 대화 내역이 없습니다.</div>`;
      return;
    }
    const wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    box.innerHTML = singles
      .map((it) => {
        const ag = AGENT_INFO[it.source] || AGENT_INFO["agent-room"];
        const sentTime = formatTimeHM(it.created_at);
        const replyTime = formatTimeHM(it.replied_at || it.created_at);
        const userHtml = `
          <div class="msg-row user">
            <div class="bubble user">
              <div class="bubble-head"><span class="sender-name user-label">나 → ${escapeText(ag.name)}</span></div>
              <div class="bubble-body">${renderMessageBody(it.message)}</div>
              <div class="bubble-foot"><span>${escapeText(sentTime)}</span>${it.status === "done" ? '<span class="read-check" title="읽음">✓✓</span>' : '<span class="sent-check" title="전송됨">✓</span>'}</div>
            </div>
          </div>`;
        let replyHtml =
          it.status === "cancelled"
            ? `<div class="relay-pill cancelled">⏹ 요청이 중단되었습니다</div>`
            : `<div class="relay-pill">${escapeText(ag.name)} 응답 대기 중…</div>`;
        if (it.status === "done" && it.reply) {
          reportStore[it.id] = { markdown: it.reply, roomName: "다이렉트" };
          const showMdBar = it.source === "gemini" && (it.reply.length >= 600 || /^#{1,5}\s/m.test(it.reply) || /\|[\s:-]+\|/.test(it.reply));
          const reportBar = showMdBar
            ? `<div class="report-toolbar">
                 <span class="report-badge">📄 씽크룸 보고서 (.md)</span>
                 <span class="report-actions">
                   <button type="button" class="report-btn" data-copy-md="${escapeAttr(it.id)}">📋 복사</button>
                   <button type="button" class="report-btn primary" data-download-md="${escapeAttr(it.id)}">📥 .md 다운로드</button>
                 </span>
               </div>`
            : "";
          replyHtml = `
            <div class="msg-row agent${showMdBar ? " report-row" : ""}">
              <span class="avatar ${ag.cls}">${ag.short}</span>
              <div class="bubble agent-bubble ${ag.cls}${showMdBar ? " final-report" : ""}">
                <div class="bubble-head">
                  <span class="sender-name ${ag.cls}">${escapeText(ag.name)}</span>
                </div>
                ${reportBar}
                <div class="bubble-body md-content">${renderAgentBody(it.reply)}</div>
                <div class="bubble-foot"><span>${escapeText(replyTime)}</span><span class="read-check" title="읽음">✓✓</span></div>
              </div>
            </div>`;
        }
        return userHtml + replyHtml;
      })
      .join("");
    smartScrollBottom(box, forceScroll || wasNearBottom);
  }

  async function refreshDirect() {
    try {
      const query = defaultRoomId ? `?room_id=${encodeURIComponent(defaultRoomId)}` : "";
      const data = await api(`/api/agent-chat/feed${query}`);
      const items = data.items || [];
      renderDirect(items);
      const toAck = items
        .filter((it) => !it.meeting_id && it.status === "done" && !it.acked)
        .map((it) => it.id);
      if (toAck.length) {
        await api("/api/muse-chat/ack", {
          method: "POST",
          body: JSON.stringify({ ids: toAck }),
        });
      }
    } catch (_) {}
  }

  $("direct-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy.direct) return;
    const typed = $("direct-input").value.trim();
    if (!typed && !attachments.direct.length) {
      setAttachError("direct", "메시지를 입력하거나 파일을 첨부해 주세요.");
      return;
    }
    setBusy("direct", true);
    setAttachError("direct", "");
    try {
      const outgoing = await buildOutgoingMessage("direct", typed);
      await api("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({
          message: outgoing.message,
          target: directTarget,
          meeting_turns: 1,
          room_id: defaultRoomId || undefined,
          client_msg_id: newClientMsgId(),
        }),
      });
      $("direct-input").value = "";
      autoResizeTextarea($("direct-input"));
      clearAttachment("direct");
      await refreshDirect();
      smartScrollBottom($("direct-list"), true);
    } catch (err) {
      setAttachError("direct", `전송 실패: ${err.message || err}`);
    } finally {
      setBusy("direct", false);
    }
  });

  // ---------- 방 목록 ----------
  function currentRoom() {
    return rooms.find((r) => r.id === currentRoomId) || null;
  }

  function syncRoomHeader() {
    const room = currentRoom();
    const name = room ? room.name : "대화방";
    $("room-title").textContent = name;
    const avatar = $("room-avatar-badge");
    if (avatar) {
      avatar.textContent = roomInitial(name);
      avatar.style.background = roomAvatarStyle(room ? room.id : "default");
    }
  }

  function renderRoomList() {
    const list = $("room-list");
    if (!list) return;
    if (!rooms.length) {
      list.innerHTML = `<li class="room-empty">방을 불러오는 중…</li>`;
      return;
    }
    const q = roomSearchQuery.trim().toLowerCase();
    const filtered = q ? rooms.filter((r) => String(r.name || "").toLowerCase().includes(q)) : rooms;
    if (!filtered.length) {
      list.innerHTML = `<li class="room-empty">검색 결과가 없습니다.</li>`;
      return;
    }
    list.innerHTML = filtered
      .map((room) => {
        const active = room.id === currentRoomId ? " active" : "";
        const pinned = room.pinned ? " pinned" : "";
        const pending = room.pending_count
          ? `<span class="room-pending" title="응답 대기">${room.pending_count}</span>`
          : "";
        const timeStr = formatTimeHM(room.updated_at);
        const countStr = `메시지 ${room.message_count || 0}건`;
        return `
          <li class="room-item${active}${pinned}" data-room-id="${escapeAttr(room.id)}">
            <button type="button" class="room-open" data-room-open="${escapeAttr(room.id)}">
              <span class="room-avatar" style="background:${roomAvatarStyle(room.id)}">${escapeText(roomInitial(room.name))}</span>
              <span class="room-info">
                <span class="room-row-top">
                  <span class="room-name">${escapeText(room.name)}</span>
                  <span class="room-time">${escapeText(timeStr)}</span>
                </span>
                <span class="room-row-bottom">
                  <span class="room-preview">${escapeText(countStr)}</span>
                  <span class="room-badges">
                    ${room.pinned ? '<span class="room-pin" title="고정됨">📌</span>' : ""}
                    ${pending}
                  </span>
                </span>
              </span>
            </button>
            <span class="room-actions">
              <button type="button" class="room-act" data-room-act="pin" data-room-id="${escapeAttr(room.id)}"
                title="${room.pinned ? "고정 해제" : "고정"}" aria-label="고정">📌</button>
              <button type="button" class="room-act" data-room-act="rename" data-room-id="${escapeAttr(room.id)}"
                title="이름 수정" aria-label="이름 수정">✏️</button>
              <button type="button" class="room-act" data-room-act="delete" data-room-id="${escapeAttr(room.id)}"
                title="삭제" aria-label="삭제">🗑️</button>
            </span>
          </li>`;
      })
      .join("");
  }

  function setRoomError(message) {
    const box = $("room-error");
    if (!box) return;
    box.textContent = message || "";
    box.classList.toggle("hidden", !message);
  }

  async function loadRooms() {
    const data = await api("/api/rooms");
    rooms = data.rooms || [];
    defaultRoomId = data.default_room_id || (rooms[0] && rooms[0].id) || "";
    if (!currentRoomId || !rooms.some((r) => r.id === currentRoomId)) {
      currentRoomId = defaultRoomId;
    }
    sessionStorage.setItem(ROOM_KEY, currentRoomId);
    renderRoomList();
    syncRoomHeader();
    return data;
  }

  async function selectRoom(roomId) {
    if (!roomId) return;
    currentRoomId = roomId;
    lastRoomSignature = "";
    lastDirectSignature = "";
    clearReportStores();
    sessionStorage.setItem(ROOM_KEY, roomId);
    closeMobileSidebar();
    renderRoomList();
    syncRoomHeader();
    setRoomError("");
    await refreshRoom();
  }

  async function togglePin(roomId) {
    const room = rooms.find((r) => r.id === roomId);
    if (!room) return;
    try {
      await api(`/api/rooms/${encodeURIComponent(roomId)}`, {
        method: "PATCH",
        body: JSON.stringify({ pinned: !room.pinned }),
      });
      await loadRooms();
    } catch (err) {
      setRoomError(`고정 변경 실패: ${err.message || err}`);
    }
  }

  async function renameRoom(roomId) {
    const room = rooms.find((r) => r.id === roomId);
    if (!room) return;
    const input = window.prompt("방 이름을 입력하세요", room.name);
    if (input === null) return;
    const name = input.trim();
    if (!name) {
      setRoomError("방 이름을 입력해 주세요.");
      return;
    }
    try {
      await api(`/api/rooms/${encodeURIComponent(roomId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name }),
      });
      await loadRooms();
    } catch (err) {
      setRoomError(`이름 수정 실패: ${err.message || err}`);
    }
  }

  async function deleteRoom(roomId) {
    const room = rooms.find((r) => r.id === roomId);
    if (!room) return;
    const ok = window.confirm(`"${room.name}" 방을 삭제할까요?\n이 방의 대화 기록도 함께 삭제됩니다.`);
    if (!ok) return;
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE" });
      if (data.default_room_id && currentRoomId === roomId) {
        currentRoomId = data.default_room_id;
        sessionStorage.setItem(ROOM_KEY, currentRoomId);
      }
      await loadRooms();
      await refreshRoom();
    } catch (err) {
      setRoomError(`삭제 실패: ${err.message || err}`);
    }
  }

  async function createRoom() {
    const input = window.prompt("새 방 이름을 입력하세요", "새 회의실");
    if (input === null) return;
    const name = input.trim();
    if (!name) {
      setRoomError("방 이름을 입력해 주세요.");
      return;
    }
    try {
      const data = await api("/api/rooms", { method: "POST", body: JSON.stringify({ name }) });
      const room = data.room;
      await loadRooms();
      if (room && room.id) await selectRoom(room.id);
    } catch (err) {
      setRoomError(`새 방 생성 실패: ${err.message || err}`);
    }
  }

  function setMobileSidebar(open) {
    const sidebar = $("room-sidebar");
    const backdrop = $("drawer-backdrop");
    const toggle = $("room-sidebar-toggle");
    if (sidebar) sidebar.classList.toggle("open", open);
    if (backdrop) backdrop.classList.toggle("hidden", !open);
    if (toggle) toggle.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function closeMobileSidebar() {
    setMobileSidebar(false);
  }

  // ---------- 에이전트 채팅방 탭 ----------
  function renderRoom(items, forceScroll = false) {
    lastRoomItems = items;
    updateRoomStatusLine();
    const box = $("room-feed");
    const sig = itemsSignature(items, currentRoomId);
    if (!forceScroll && sig === lastRoomSignature) return;
    lastRoomSignature = sig;

    if (!items.length) {
      const name = currentRoom() ? currentRoom().name : "이 방";
      box.innerHTML = `<div class="relay-pill">아직 대화가 없습니다. 새 주제를 입력해 보세요.</div>`;
      return;
    }

    const wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    const roomName = currentRoom() ? currentRoom().name : "회의실";
    const html = [];
    for (const it of items) {
      const ag = AGENT_INFO[it.source] || AGENT_INFO["agent-room"];
      const isMeeting = Boolean(it.meeting_id);
      const modeTag = it.meeting_mode === "2way" ? "2인 " : it.meeting_mode === "3way" ? "3인 " : "";
      const badge = isMeeting
        ? `<span class="turn-badge">${modeTag}회의 ${it.turn_index}/${it.max_turns}</span>`
        : "";
      const sentTime = formatTimeHM(it.created_at);
      const replyTime = formatTimeHM(it.replied_at || it.created_at);

      if (!isMeeting) {
        html.push(`
          <div class="msg-row user">
            <div class="bubble user">
              <div class="bubble-head"><span class="sender-name user-label">나 → ${escapeText(ag.name)}</span></div>
              <div class="bubble-body">${renderMessageBody(it.message)}</div>
              <div class="bubble-foot"><span>${escapeText(sentTime)}</span>${it.status === "done" ? '<span class="read-check" title="읽음">✓✓</span>' : '<span class="sent-check" title="전송됨">✓</span>'}</div>
            </div>
          </div>`);
      } else if (it.turn_index === 1) {
        html.push(`
          <div class="msg-row user">
            <div class="bubble user">
              <div class="bubble-head"><span class="sender-name user-label">나</span>${badge}</div>
              <div class="bubble-body">${renderMessageBody(stripTurnPrefix(it.message))}</div>
              <div class="bubble-foot"><span>${escapeText(sentTime)}</span>${it.status === "done" ? '<span class="read-check" title="읽음">✓✓</span>' : '<span class="sent-check" title="전송됨">✓</span>'}</div>
            </div>
          </div>`);
      } else {
        const finalNote = isFinalReportItem(it) ? " (최종 .md 보고서 작성)" : "";
        html.push(
          `<div class="relay-pill">🤝 회의 ${it.turn_index}/${it.max_turns} · ${escapeText(ag.name)}${finalNote}</div>`
        );
      }

      if (it.status === "done" && it.reply) {
        const finalReport = isFinalReportItem(it);
        reportStore[it.id] = { markdown: it.reply, roomName };
        if (finalReport && it.meeting_id) {
          meetingExportStore[it.meeting_id] = {
            markdown: buildMeetingTranscriptMd(it.meeting_id, items, roomName),
            roomName,
          };
        }
        const reportBar = finalReport
          ? `<div class="report-toolbar">
               <span class="report-badge">📄 씽크룸 최종 보고서 (.md · ${it.reply.length.toLocaleString("ko-KR")}자)</span>
               <span class="report-actions">
                 <button type="button" class="report-btn" data-copy-md="${escapeAttr(it.id)}">📋 복사</button>
                 <button type="button" class="report-btn primary" data-download-md="${escapeAttr(it.id)}">📥 보고서 .md</button>
                 ${it.meeting_id ? `<button type="button" class="report-btn" data-download-meeting="${escapeAttr(it.meeting_id)}">📦 회의 전체 .md</button>` : ""}
               </span>
             </div>`
          : "";
        html.push(`
          <div class="msg-row agent${finalReport ? " report-row" : ""}">
            <span class="avatar ${ag.cls}">${ag.short}</span>
            <div class="bubble agent-bubble ${ag.cls}${finalReport ? " final-report" : ""}">
              <div class="bubble-head">
                <span class="sender-name ${ag.cls}">${escapeText(ag.name)}</span>
                ${badge}
              </div>
              ${reportBar}
              <div class="bubble-body md-content">${renderAgentBody(it.reply)}</div>
              <div class="bubble-foot"><span>${escapeText(replyTime)}</span><span class="read-check" title="읽음">✓✓</span></div>
            </div>
          </div>`);
      }
      if (it.status === "cancelled") {
        html.push(
          `<div class="relay-pill cancelled">⏹ ${escapeText(ag.name)} 차례에서 회의가 중단되었습니다</div>`
        );
      }
    }
    box.innerHTML = html.join("");
    smartScrollBottom(box, forceScroll || wasNearBottom);
  }

  async function refreshRoom() {
    if (!currentRoomId) return;
    try {
      const data = await api(`/api/agent-chat/feed?room_id=${encodeURIComponent(currentRoomId)}`);
      renderRoom(data.items || []);
    } catch (_) {}
  }

  $("room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy.room) return;
    const typed = $("room-input").value.trim();
    if (!typed && !attachments.room.length) {
      setAttachError("room", "메시지를 입력하거나 파일을 첨부해 주세요.");
      return;
    }
    setBusy("room", true);
    setAttachError("room", "");
    setRoomError("");
    try {
      const outgoing = await buildOutgoingMessage("room", typed);
      const isMeeting = roomMode === "meeting";
      await api("/api/muse-chat/send", {
        method: "POST",
        body: JSON.stringify({
          message: outgoing.message,
          target: isMeeting
            ? roomMeetingMode === "2way"
              ? "gemini"
              : "agent-room"
            : $("room-single-target").value,
          meeting_turns: isMeeting ? roomTurns : 1,
          meeting_mode: isMeeting ? roomMeetingMode : undefined,
          room_id: currentRoomId || undefined,
          client_msg_id: newClientMsgId(),
        }),
      });
      $("room-input").value = "";
      autoResizeTextarea($("room-input"));
      clearAttachment("room");
      await loadRooms();
      await refreshRoom();
      smartScrollBottom($("room-feed"), true);
    } catch (err) {
      setAttachError("room", `전송 실패: ${err.message || err}`);
    } finally {
      setBusy("room", false);
    }
  });

  $("room-list").addEventListener("click", async (e) => {
    const action = e.target.closest("[data-room-act]");
    if (action) {
      const roomId = action.dataset.roomId;
      if (action.dataset.roomAct === "pin") await togglePin(roomId);
      else if (action.dataset.roomAct === "rename") await renameRoom(roomId);
      else if (action.dataset.roomAct === "delete") await deleteRoom(roomId);
      return;
    }
    const open = e.target.closest("[data-room-open]");
    if (open) await selectRoom(open.dataset.roomOpen);
  });

  $("btn-new-room").addEventListener("click", createRoom);

  $("room-sidebar-toggle").addEventListener("click", () => {
    const sidebar = $("room-sidebar");
    const open = !sidebar.classList.contains("open");
    setMobileSidebar(open);
  });

  const mobileDrawerBtn = $("btn-mobile-drawer");
  if (mobileDrawerBtn) {
    mobileDrawerBtn.addEventListener("click", () => setMobileSidebar(true));
  }

  const drawerBackdrop = $("drawer-backdrop");
  if (drawerBackdrop) {
    drawerBackdrop.addEventListener("click", () => closeMobileSidebar());
  }

  $("btn-clear-ui").addEventListener("click", async () => {
    if (!currentRoomId) return;
    setRoomError("");
    try {
      const data = await api("/api/agent-chat/clear", {
        method: "POST",
        body: JSON.stringify({ room_id: currentRoomId }),
      });
      await refreshRoom();
      const room = currentRoom();
      $("room-status").textContent = data.cleared_at
        ? `${room ? room.name : "이 방"} 대화를 정리했습니다 · 되돌리기로 복원`
        : "모두 응답 완료";
    } catch (err) {
      setRoomError(`정리 실패: ${err.message || err}`);
    }
  });

  $("btn-restore-ui").addEventListener("click", async () => {
    if (!currentRoomId) return;
    setRoomError("");
    try {
      await api("/api/agent-chat/undo", {
        method: "POST",
        body: JSON.stringify({ room_id: currentRoomId }),
      });
      await refreshRoom();
    } catch (err) {
      setRoomError(`되돌리기 실패: ${err.message || err}`);
    }
  });

  // ---------- 모드/대상 UI ----------
  function syncModeUI() {
    const preset = TURNS_PRESETS[roomMeetingMode] || TURNS_PRESETS["2way"];
    if (!preset.options.includes(roomTurns)) {
      roomTurns = preset.defaultTurns;
    }
    sessionStorage.setItem(MODE_KEY, roomMode);
    sessionStorage.setItem(MEETING_MODE_KEY, roomMeetingMode);
    sessionStorage.setItem(TURNS_KEY, String(roomTurns));

    document.querySelectorAll("#mode-toggle .mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === roomMode);
    });
    document.querySelectorAll("#meeting-mode-toggle .mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.meetingMode === roomMeetingMode);
    });

    const isMeeting = roomMode === "meeting";
    const mmToggle = $("meeting-mode-toggle");
    if (mmToggle) mmToggle.classList.toggle("hidden", !isMeeting);

    const pillsWrap = $("turns-pills");
    if (pillsWrap) {
      pillsWrap.classList.toggle("hidden", !isMeeting);
      pillsWrap.innerHTML = preset.options
        .map(
          (n) =>
            `<button type="button" class="pill${n === roomTurns ? " active" : ""}" data-turns="${n}">${n}턴</button>`
        )
        .join("");
    }
    $("room-target-wrap").classList.toggle("hidden", isMeeting);

    $("room-input").placeholder = "";
    $("room-send-btn").textContent = "➤";
    $("room-send-btn").title = isMeeting ? "자동 회의 시작" : "보내기";
  }

  function startApp() {
    $("login-screen").classList.add("hidden");
    $("app-screen").classList.remove("hidden");
    $("user-email").textContent = sessionStorage.getItem(EMAIL_KEY) || "";
    syncModeUI();
    bindAttachment("direct");
    bindAttachment("room");
    loadRooms()
      .catch((err) => setRoomError(`방 목록을 불러오지 못했습니다: ${err.message || err}`))
      .finally(() => {
        refreshDirect();
        refreshRoom();
      });
    clearInterval(directTimer);
    clearInterval(roomTimer);
    clearInterval(statusTicker);
    directTimer = setInterval(() => {
      if (document.hidden) return;
      refreshDirect();
      loadRooms().catch(() => {});
    }, 25000);
    roomTimer = setInterval(() => {
      if (document.hidden) return;
      refreshRoom();
    }, 28000);
    statusTicker = setInterval(() => {
      if (!document.hidden) updateRoomStatusLine();
    }, 1000);
  }

  // ---------- 이벤트 배선 ----------
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.remove("hidden");
      if (btn.dataset.tab === "room") refreshRoom();
      else refreshDirect();
    });
  });

  document.querySelectorAll("#direct-targets .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      directTarget = btn.dataset.target;
      document.querySelectorAll("#direct-targets .pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  document.querySelectorAll("#mode-toggle .mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      roomMode = btn.dataset.mode;
      syncModeUI();
    });
  });

  document.querySelectorAll("#meeting-mode-toggle .mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextMode = btn.dataset.meetingMode;
      if (!TURNS_PRESETS[nextMode]) return;
      if (roomMeetingMode !== nextMode) {
        roomMeetingMode = nextMode;
        roomTurns = TURNS_PRESETS[nextMode].defaultTurns;
      }
      syncModeUI();
    });
  });

  const turnsPillsEl = $("turns-pills");
  if (turnsPillsEl) {
    turnsPillsEl.addEventListener("click", (e) => {
      const btn = e.target.closest(".pill[data-turns]");
      if (!btn) return;
      roomTurns = Number(btn.dataset.turns);
      syncModeUI();
    });
  }

  $("btn-refresh").addEventListener("click", async () => {
    await loadRooms().catch(() => {});
    refreshDirect();
    refreshRoom();
  });

  $("btn-logout").addEventListener("click", () => logout(""));

  // Telegram 스타일 입력 UX: Enter 전송 / Shift+Enter 줄바꿈 + 자동 높이 조절
  [
    ["direct-input", "direct-form"],
    ["room-input", "room-form"],
  ].forEach(([inputId, formId]) => {
    const el = $(inputId);
    const form = $(formId);
    if (!el || !form) return;
    el.addEventListener("input", () => autoResizeTextarea(el));
    const isTouchDevice = () => window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouchDevice()) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
  });

  // 대화방 실시간 검색
  const searchInput = $("room-search");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      roomSearchQuery = searchInput.value || "";
      renderRoomList();
    });
  }

  // .md 보고서 다운로드 & 복사 버튼 위임 이벤트
  document.addEventListener("click", (e) => {
    const dl = e.target.closest("[data-download-md]");
    if (dl) {
      downloadMarkdownReport(dl.dataset.downloadMd);
      return;
    }
    const dlAll = e.target.closest("[data-download-meeting]");
    if (dlAll) {
      downloadMeetingMarkdown(dlAll.dataset.downloadMeeting);
      return;
    }
    const cp = e.target.closest("[data-copy-md]");
    if (cp) {
      copyMarkdownReport(cp.dataset.copyMd, cp);
    }
  });

  window.handleGoogleCredential = async (response) => {
    try {
      const res = await fetch(`${RELAY_URL}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: response.credential }),
      });
      if (!res.ok) {
        const err = await res.text();
        throw new Error(err || `HTTP ${res.status}`);
      }
      const data = await res.json();
      sessionStorage.setItem(TOKEN_KEY, data.token);
      sessionStorage.setItem(EMAIL_KEY, data.email);
      $("login-error").classList.add("hidden");
      startApp();
    } catch (err) {
      $("login-error").textContent = `로그인 실패: ${err.message}`;
      $("login-error").classList.remove("hidden");
    }
  };

  const cancelBtn = $("btn-cancel-meeting");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", async () => {
      if (!currentRoomId) return;
      const ok = window.confirm("진행 중인 회의(대기 중인 응답)를 중단할까요?");
      if (!ok) return;
      setRoomError("");
      try {
        const pending = lastRoomItems.find((it) => it.status === "pending");
        const payload = { room_id: currentRoomId };
        if (pending) {
          if (pending.meeting_id) payload.meeting_id = pending.meeting_id;
          else if (pending.id) payload.item_id = pending.id;
        }
        await api("/api/agent-chat/cancel", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        lastRoomSignature = "";
        await loadRooms();
        await refreshRoom();
      } catch (err) {
        setRoomError(`회의 중단 실패: ${err.message || err}`);
      }
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && getToken()) {
      loadRooms().catch(() => {});
      refreshRoom();
      refreshDirect();
    }
  });

  window.addEventListener("load", () => {
    if (getToken()) {
      startApp();
      return;
    }
    initGoogleSignIn();
  });
})();
