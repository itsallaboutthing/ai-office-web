(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = String(cfg.RELAY_URL || "").replace(/\/+$/, "");
  const GOOGLE_CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || "");

  const TOKEN_KEY = "ai_office_session_token";
  const EMAIL_KEY = "ai_office_user_email";
  const MODE_KEY = "ai_office_room_mode";
  const TURNS_KEY = "ai_office_room_turns";
  const ROOM_KEY = "ai_office_current_room";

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
  let roomTurns = Number(sessionStorage.getItem(TURNS_KEY) || "6");
  if (![3, 6, 9].includes(roomTurns)) roomTurns = 6;

  let directTimer = null;
  let roomTimer = null;

  // 멀티 방 상태
  let rooms = [];
  let currentRoomId = sessionStorage.getItem(ROOM_KEY) || "";
  let defaultRoomId = "";

  // 첨부 상태(탭별 최대 5개까지 누적, 파일 객체는 전송 전까지 메모리에만 둔다)
  const attachments = { direct: [], room: [] };
  const busy = { direct: false, room: false };

  const $ = (id) => document.getElementById(id);

  function getToken() {
    return sessionStorage.getItem(TOKEN_KEY) || "";
  }

  function logout(msg) {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
    clearInterval(directTimer);
    clearInterval(roomTimer);
    $("app-screen").classList.add("hidden");
    $("login-screen").classList.remove("hidden");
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

  // ---------- 비서실 지시 탭 ----------
  function renderDirect(items) {
    const box = $("direct-list");
    const singles = items.filter((it) => !it.meeting_id);
    if (!singles.length) {
      box.innerHTML = `<div class="relay-pill">아직 1회 지시 내역이 없습니다.</div>`;
      return;
    }
    box.innerHTML = singles
      .map((it) => {
        const ag = AGENT_INFO[it.source] || AGENT_INFO["agent-room"];
        const userHtml = `
          <div class="msg-row user">
            <div class="msg-meta"><span>나 → ${escapeText(ag.name)}</span></div>
            <div class="bubble user">${renderMessageBody(it.message)}</div>
          </div>`;
        const replyHtml =
          it.status === "done" && it.reply
            ? `<div class="msg-row agent">
                 <div class="msg-meta">
                   <span class="avatar ${ag.cls}">${ag.short}</span>
                   <span>${escapeText(ag.name)}</span>
                 </div>
                 <div class="bubble ${ag.cls}">${renderMessageBody(it.reply)}</div>
               </div>`
            : `<div class="relay-pill">${escapeText(ag.name)} 응답 대기 중…</div>`;
        return userHtml + replyHtml;
      })
      .join("");
    box.scrollTop = box.scrollHeight;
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
        }),
      });
      $("direct-input").value = "";
      clearAttachment("direct");
      await refreshDirect();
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

  function renderRoomList() {
    const list = $("room-list");
    if (!list) return;
    if (!rooms.length) {
      list.innerHTML = `<li class="room-empty">방을 불러오는 중…</li>`;
      return;
    }
    list.innerHTML = rooms
      .map((room) => {
        const active = room.id === currentRoomId ? " active" : "";
        const pinned = room.pinned ? " pinned" : "";
        const pending = room.pending_count
          ? `<span class="room-pending" title="응답 대기">${room.pending_count}</span>`
          : "";
        return `
          <li class="room-item${active}${pinned}" data-room-id="${escapeAttr(room.id)}">
            <button type="button" class="room-open" data-room-open="${escapeAttr(room.id)}">
              <span class="room-pin">${room.pinned ? "📌" : ""}</span>
              <span class="room-name">${escapeText(room.name)}</span>
              ${pending}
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
    const room = currentRoom();
    $("room-title").textContent = room ? room.name : "대화방";
    return data;
  }

  async function selectRoom(roomId) {
    if (!roomId) return;
    currentRoomId = roomId;
    sessionStorage.setItem(ROOM_KEY, roomId);
    closeMobileSidebar();
    renderRoomList();
    const room = currentRoom();
    $("room-title").textContent = room ? room.name : "대화방";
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

  function closeMobileSidebar() {
    const sidebar = $("room-sidebar");
    if (!sidebar) return;
    sidebar.classList.remove("open");
    const toggle = $("room-sidebar-toggle");
    if (toggle) toggle.setAttribute("aria-expanded", "false");
  }

  // ---------- 에이전트 채팅방 탭 ----------
  function renderRoom(items) {
    const box = $("room-feed");
    const hasPending = items.some((it) => it.status === "pending");
    $("room-status").textContent = hasPending ? "다음 답변을 기다려요" : "모두 응답 완료";

    if (!items.length) {
      const name = currentRoom() ? currentRoom().name : "이 방";
      box.innerHTML = `<div class="relay-pill">${escapeText(name)}에 아직 대화가 없습니다. 새 대화를 시작해 보세요.</div>`;
      return;
    }

    const html = [];
    for (const it of items) {
      const ag = AGENT_INFO[it.source] || AGENT_INFO["agent-room"];
      const isMeeting = Boolean(it.meeting_id);
      const badge = isMeeting
        ? `<span class="turn-badge">회의 ${it.turn_index}/${it.max_turns}</span>`
        : "";

      if (!isMeeting) {
        html.push(`
          <div class="msg-row user">
            <div class="msg-meta"><span>나 → ${escapeText(ag.name)}</span></div>
            <div class="bubble user">${renderMessageBody(it.message)}</div>
          </div>`);
      } else if (it.turn_index === 1) {
        html.push(`
          <div class="msg-row user">
            <div class="msg-meta"><span>나</span>${badge}</div>
            <div class="bubble user">${renderMessageBody(stripTurnPrefix(it.message))}</div>
          </div>`);
      } else {
        html.push(
          `<div class="relay-pill">🤝 회의 ${it.turn_index}/${it.max_turns} · ${escapeText(ag.name)}에게 전달 중</div>`
        );
      }

      if (it.status === "done" && it.reply) {
        html.push(`
          <div class="msg-row agent">
            <div class="msg-meta">
              <span class="avatar ${ag.cls}">${ag.short}</span>
              <span>${escapeText(ag.name)}</span>
              ${badge}
            </div>
            <div class="bubble ${ag.cls}">${renderMessageBody(it.reply)}</div>
          </div>`);
      }
    }
    box.innerHTML = html.join("");
    box.scrollTop = box.scrollHeight;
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
          target: isMeeting ? "agent-room" : $("room-single-target").value,
          meeting_turns: isMeeting ? roomTurns : 1,
          room_id: currentRoomId || undefined,
        }),
      });
      $("room-input").value = "";
      clearAttachment("room");
      await loadRooms();
      await refreshRoom();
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
    sidebar.classList.toggle("open", open);
    $("room-sidebar-toggle").setAttribute("aria-expanded", open ? "true" : "false");
  });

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
    sessionStorage.setItem(MODE_KEY, roomMode);
    sessionStorage.setItem(TURNS_KEY, String(roomTurns));
    document.querySelectorAll("#mode-toggle .mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === roomMode);
    });
    document.querySelectorAll("#turns-pills .pill").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.turns) === roomTurns);
    });
    const isMeeting = roomMode === "meeting";
    $("turns-pills").classList.toggle("hidden", !isMeeting);
    $("room-target-wrap").classList.toggle("hidden", isMeeting);
    $("room-input").placeholder = isMeeting
      ? `${roomTurns}턴 자동 회의 주제를 입력하세요 (뮤즈 → 피클 → 제미나이)...`
      : "선택한 AI에게 1회 질문을 입력하세요...";
    $("room-send-btn").textContent = isMeeting ? "시작" : "보내기";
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
    directTimer = setInterval(() => {
      refreshDirect();
      loadRooms().catch(() => {});
    }, 25000);
    roomTimer = setInterval(refreshRoom, 28000);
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

  document.querySelectorAll("#turns-pills .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      roomTurns = Number(btn.dataset.turns);
      syncModeUI();
    });
  });

  $("btn-refresh").addEventListener("click", async () => {
    await loadRooms().catch(() => {});
    refreshDirect();
    refreshRoom();
  });

  $("btn-logout").addEventListener("click", () => logout(""));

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

  window.addEventListener("load", () => {
    if (getToken()) {
      startApp();
      return;
    }
    if (window.google && window.google.accounts && GOOGLE_CLIENT_ID) {
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: window.handleGoogleCredential,
      });
      window.google.accounts.id.renderButton($("g_id_signin"), {
        theme: "outline",
        size: "large",
        width: 260,
      });
    }
  });
})();
