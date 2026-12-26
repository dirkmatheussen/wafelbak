(function () {
  const status = document.getElementById("prizeStatus");
  const loginForm = document.getElementById("prizeLoginForm");
  const unlockForm = document.getElementById("prizeUnlockForm");
  const admin = document.getElementById("prizeAdmin");
  const namesField = document.getElementById("contestantNames");
  const voteWindowLabel = document.getElementById("voteWindowLabel");
  const ballotCount = document.getElementById("ballotCount");
  const adminResults = document.getElementById("adminResults");
  const qrBox = document.getElementById("qrBox");
  const voteLink = document.getElementById("voteLink");

  async function request(path, options) {
    const response = await fetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "Er ging iets mis. Probeer opnieuw.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function voteUrl() {
    return new URL("./stemmen", window.location.href).href;
  }

  function drawQr() {
    const url = voteUrl();
    voteLink.href = url;
    voteLink.textContent = url;
    qrBox.replaceChildren();
    if (typeof qrcode !== "function") {
      qrBox.textContent = url;
      return;
    }
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    qrBox.innerHTML = qr.createSvgTag(6, 2);
  }

  function renderAdmin(data) {
    namesField.value = data.contestants.map((item) => item.name).join("\n");
    namesField.disabled = data.status === "open" || data.ballotCount > 0;
    document.getElementById("saveContestants").disabled = namesField.disabled;
    const labels = {
      draft: "De stemming is nog niet gestart.",
      open: "De stemming is open. Het publiek kan nu stemmen.",
      closed: "De stemming is gestopt.",
    };
    voteWindowLabel.textContent = labels[data.status] || data.status;
    ballotCount.textContent = `${data.ballotCount} uitgebrachte stem${data.ballotCount === 1 ? "" : "men"}.`;
    adminResults.replaceChildren();
    for (const row of data.results) {
      const item = document.createElement("li");
      item.textContent = `${row.place}. ${row.name} — ${row.points} ${row.points === 1 ? "punt" : "punten"} (${row.firsts}× eerste)`;
      adminResults.append(item);
    }
    drawQr();
  }

  async function loadAdmin() {
    loginForm.hidden = true;
    unlockForm.hidden = true;
    const session = await request("/api/session");
    if (!session.adminEligible) {
      admin.hidden = true;
      loginForm.hidden = false;
      status.textContent = "Meld je aan als organisator om verder te gaan.";
      return;
    }
    if (!session.admin) {
      admin.hidden = true;
      unlockForm.hidden = false;
      status.textContent = "Vul je admin-code in.";
      return;
    }
    const data = await request("/api/admin/vote");
    admin.hidden = false;
    status.textContent = "";
    renderAdmin(data);
  }

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(loginForm));
    status.textContent = "Aanmelden…";
    try {
      await request("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await loadAdmin();
    } catch (error) {
      status.textContent = error.message;
    }
  });

  unlockForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(unlockForm));
    status.textContent = "Admin-code controleren…";
    try {
      await request("/api/admin/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await loadAdmin();
    } catch (error) {
      status.textContent = error.message;
    }
  });

  document.getElementById("saveContestants").addEventListener("click", async () => {
    const names = namesField.value.split("\n").map((line) => line.trim()).filter(Boolean);
    status.textContent = "Lijst bewaren…";
    try {
      const data = await request("/api/admin/vote/contestants", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ names }),
      });
      status.textContent = "Deelnemerslijst bewaard.";
      renderAdmin(data);
    } catch (error) {
      status.textContent = error.message;
    }
  });

  async function postAdmin(path, body, okMessage) {
    status.textContent = "Bezig…";
    try {
      const data = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      });
      status.textContent = okMessage;
      renderAdmin(data);
    } catch (error) {
      status.textContent = error.message;
    }
  }

  document.getElementById("startVote").addEventListener("click", () => {
    postAdmin("/api/admin/vote/start", {}, "Stemming gestart.");
  });
  document.getElementById("stopVote").addEventListener("click", () => {
    postAdmin("/api/admin/vote/stop", {}, "Stemming gestopt.");
  });
  document.getElementById("resetVote").addEventListener("click", () => {
    if (!window.confirm("Alle stemmen wissen en een nieuwe ronde klaarzetten?")) return;
    postAdmin("/api/admin/vote/reset", {}, "Nieuwe ronde klaar. Je kunt de lijst opnieuw aanpassen.");
  });
  document.getElementById("showResults").addEventListener("click", () => {
    postAdmin("/api/admin/vote/results", { show: true }, "Uitslag is zichtbaar op de stempagina.");
  });
  document.getElementById("hideResults").addEventListener("click", () => {
    postAdmin("/api/admin/vote/results", { show: false }, "Uitslag is verborgen voor het publiek.");
  });

  loadAdmin().catch((error) => {
    status.textContent = error.message;
  });
})();
