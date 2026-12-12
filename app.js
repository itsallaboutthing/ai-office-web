(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_URL = String(cfg.RELAY_URL || "").replace(/\/+$/, "");
  const GOOGLE_CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || "");

  const TOKEN_KEY = "ai_office_session_token";
  const EMAIL_KEY = "ai_office_user_email";
  const MODE_KEY = "ai_office_room_mode";
  const TURNS_KEY = "ai_office_room_turns";
  const HIDDEN_BEFORE_KEY = "ai_office_hidden_before";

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
    if (!res.ok) {
      const text = await res.text();
      throw new Error(text || `HTTP ${res.status}`);
    }
    return res.json();
  }

  function stripTurnPrefix(text) {
    return String(text || "").replace(/^\[자동 회의 \d+\/\d+\]\s*/, "");
  }

  function escapeText(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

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
            <div class="bubble user">${escapeText(it.message)}</div>
          </div>`;
        const replyHtml =
          it.status === "done" && it.reply
            ? `<div class="msg-row agent">
                 <div class="msg-meta">
                   <span class="avatar ${ag.cls}">${ag.short}</span>
                   <span>${escapeText(ag.name)}</span>
                 </div>
                 <div class="bubble ${ag.cls}">${escapeText(it.reply)}</div>
               </div>`
            : `<div class="relay-pill">${escapeText(ag.name)} 응답 대기 중…</div>`;
        return userHtml + replyHtml;
      })
      .join("");
    box.scrollTop = box.scrollHeight;
  }

  function renderRoom(items) {
    const box = $("room-feed");
    const hiddenBefore = sessionStorage.getItem(HIDDEN_BEFORE_KEY) || "";
    const visible = hiddenBefore
      ? items.filter((it) => (it.created_at || "") > hiddenBefore)
      : items;

    const hasPending = items.some((it) => it.status === "pending");
    $("room-status").textContent = hasPending ? "다음 답변을 기다려요" : "모두 응답 완료";

    if (!visible.length) {
      box.innerHTML = `<div class="relay-pill">새 대화를 시작해 보세요.</div>`;
      return;
    }

    const html = [];
    for (const it of visible) {
      const ag = AGENT_INFO[it.source] || AGENT_INFO["agent-room"];
      const isMeeting = Boolean(it.meeting_id);
      const badge = isMeeting
        ? `<span class="turn-badge">회의 ${it.turn_index}/${it.max_turns}</span>`
        : "";

      if (!isMeeting) {
        html.push(`
          <div class="msg-row user">
            <div class="msg-meta"><span>나 → ${escapeText(ag.name)}</span></div>
            <div class="bubble user">${escapeText(it.message)}</div>
          </div>`);
      } else if (it.turn_index === 1) {
        html.push(`
          <div class="msg-row user">
            <div class="msg-meta"><span>나</span>${badge}</div>
            <div class="bubble user">${escapeText(stripTurnPrefix(it.message))}</div>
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
            <div class="bubble ${ag.cls}">${escapeText(it.reply)}</div>
          </div>`);
      }
    }
    box.innerHTML = html.join("");
    box.scrollTop = box.scrollHeight;
  }

  async function refreshDirect() {
    try {
      const data = await api("/api/agent-chat/feed");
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

  async function refreshRoom() {
    try {
      const data = await api("/api/agent-chat/feed");
      renderRoom(data.items || []);
    } catch (_) {}
  }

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
  }

  function startApp() {
    $("login-screen").classList.add("hidden");
    $("app-screen").classList.remove("hidden");
    $("user-email").textContent = sessionStorage.getItem(EMAIL_KEY) || "";
    syncModeUI();
    refreshDirect();
    refreshRoom();
    clearInterval(directTimer);
    clearInterval(roomTimer);
    directTimer = setInterval(refreshDirect, 25000);
    roomTimer = setInterval(refreshRoom, 28000);
  }

  // Event wiring
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.remove("hidden");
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

  $("direct-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("direct-input").value.trim();
    if (!msg) return;
    $("direct-input").value = "";
    await api("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({ message: msg, target: directTarget, meeting_turns: 1 }),
    });
    await refreshDirect();
  });

  $("room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("room-input").value.trim();
    if (!msg) return;
    $("room-input").value = "";
    const isMeeting = roomMode === "meeting";
    await api("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({
        message: msg,
        target: isMeeting ? "agent-room" : $("room-single-target").value,
        meeting_turns: isMeeting ? roomTurns : 1,
      }),
    });
    await refreshRoom();
  });

  $("btn-clear-ui").addEventListener("click", () => {
    sessionStorage.setItem(HIDDEN_BEFORE_KEY, new Date().toISOString());
    refreshRoom();
  });

  $("btn-restore-ui").addEventListener("click", () => {
    sessionStorage.removeItem(HIDDEN_BEFORE_KEY);
    refreshRoom();
  });

  $("btn-refresh").addEventListener("click", () => {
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
