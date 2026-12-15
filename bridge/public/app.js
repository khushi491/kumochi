// Kumochi phone PWA client. Uses the free browser Web Speech API for STT and TTS.
(() => {
  const $ = (id) => document.getElementById(id);
  const conn = $("conn");
  let ws = null;
  let authed = false;
  let token = localStorage.getItem("kumochi.token") || "";

  function setConn(text, ok) {
    conn.textContent = text;
    conn.className = "pill" + (ok ? " ok" : "");
  }

  function addMsg(role, text) {
    const d = document.createElement("div");
    d.className = "msg " + role;
    d.textContent = text;
    $("transcript").appendChild(d);
    $("transcript").scrollTop = $("transcript").scrollHeight;
  }

  function sendJson(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(proto + "//" + location.host + "/ws");
    setConn("connecting", false);
    ws.onopen = () => sendJson({ type: "auth", token, device: "phone-pwa" });
    ws.onclose = () => {
      authed = false;
      setConn("disconnected", false);
      setTimeout(connect, 2000);
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      handle(m);
    };
  }

  function renderPending(list) {
    const ul = $("pending");
    ul.innerHTML = "";
    if (!list || list.length === 0) {
      const li = document.createElement("li");
      li.className = "muted";
      li.textContent = "None";
      ul.appendChild(li);
      return;
    }
    for (const p of list) {
      const li = document.createElement("li");
      li.className = "item";
      const s = document.createElement("div");
      s.className = "summary";
      s.textContent = p.summary;
      const meta = document.createElement("div");
      meta.className = "muted";
      const reason = p.details && p.details.reason ? p.details.reason + " · " : "";
      meta.textContent = reason + "expires " + new Date(p.expiresAt).toLocaleTimeString();
      const row = document.createElement("div");
      row.className = "row";
      const a = document.createElement("button");
      a.className = "ok";
      a.textContent = "Approve";
      a.onclick = () => sendJson({ type: "approval_decision", id: p.id, decision: "approve" });
      const d = document.createElement("button");
      d.className = "danger";
      d.textContent = "Deny";
      d.onclick = () => sendJson({ type: "approval_decision", id: p.id, decision: "deny" });
      row.append(a, d);
      li.append(s, meta, row);
      ul.appendChild(li);
    }
  }

  function renderKill(state) {
    const engaged = !!(state && state.engaged);
    $("killState").textContent = engaged ? "ENGAGED: all actions halted" : "off";
    $("killBtn").hidden = engaged;
    $("releaseBtn").hidden = !engaged;
    $("killBtn").parentElement.classList.toggle("engaged", engaged);
  }

  function speak(text) {
    if (!$("speakToggle").checked || !("speechSynthesis" in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    window.speechSynthesis.speak(u);
  }

  function handle(m) {
    switch (m.type) {
      case "hello":
        break;
      case "auth_ok":
        authed = true;
        setConn("connected", true);
        $("pair").hidden = true;
        $("app").hidden = false;
        localStorage.setItem("kumochi.token", token);
        break;
      case "auth_failed":
        localStorage.removeItem("kumochi.token");
        $("pair").hidden = false;
        $("app").hidden = true;
        setConn("pairing failed", false);
        break;
      case "snapshot":
        renderKill(m.killSwitch);
        renderPending(m.pending);
        if (m.eve && !m.eve.reachable) addMsg("system", "eve agent not reachable yet");
        break;
      case "pending":
        renderPending(m.pending);
        if (m.pending && m.pending.length && navigator.vibrate) navigator.vibrate(200);
        break;
      case "kill_switch":
        renderKill(m.state);
        break;
      case "user_text":
        addMsg("user", m.text);
        break;
      case "assistant_text":
        addMsg("assistant", m.text);
        if (m.final) speak(m.text);
        break;
      case "tool_activity":
        if (m.phase === "requested" && m.tool) addMsg("system", "tool: " + m.tool);
        break;
      case "approval_result":
        if (!m.ok) addMsg("system", "approval not applied: " + (m.reason || "unknown"));
        break;
      case "audit":
        $("audit").textContent = (m.entries || []).map((x) => JSON.stringify(x)).join("\n");
        break;
      case "error":
        addMsg("system", "error: " + m.error + (m.detail ? " (" + m.detail + ")" : ""));
        break;
    }
  }

  $("pairBtn").onclick = () => {
    token = $("token").value.trim();
    if (ws) ws.close();
    else connect();
  };
  $("killBtn").onclick = () => {
    if (confirm("Stop all Kumochi actions now?")) sendJson({ type: "kill_switch", engage: true });
  };
  $("releaseBtn").onclick = () => {
    if (confirm("Release the kill switch and allow actions again?")) sendJson({ type: "kill_switch", engage: false });
  };
  $("auditBtn").onclick = () => sendJson({ type: "get_audit" });
  $("textForm").onsubmit = (e) => {
    e.preventDefault();
    const t = $("textInput").value.trim();
    if (t) sendJson({ type: "user_text", text: t });
    $("textInput").value = "";
  };

  // Speech recognition (Chrome/Android; Safari partial). Prototype only.
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  let listening = false;
  if (!SR) {
    $("micBtn").disabled = true;
    $("speechNote").textContent = "Speech recognition is not available in this browser. Use the text box.";
  } else if (!window.isSecureContext) {
    $("speechNote").textContent =
      "Microphone and speech recognition need a secure context (HTTPS or localhost). Over plain http on the LAN the mic will likely be blocked.";
  }
  $("micBtn").onclick = () => {
    if (!SR) return;
    if (listening) {
      listening = false;
      rec && rec.stop();
      $("micBtn").textContent = "🎙️ Start listening";
      return;
    }
    rec = new SR();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = navigator.language || "en-US";
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) {
          const text = e.results[i][0].transcript.trim();
          if (text) sendJson({ type: "user_text", text });
        }
      }
    };
    rec.onend = () => {
      if (listening && authed) { try { rec.start(); } catch {} }
    };
    rec.onerror = (e) => { $("speechNote").textContent = "Speech error: " + e.error; };
    listening = true;
    rec.start();
    $("micBtn").textContent = "⏹️ Stop listening";
  };

  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  if (token) connect();
  else $("pair").hidden = false;
})();
