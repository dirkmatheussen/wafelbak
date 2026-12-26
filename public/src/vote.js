(function () {
  const status = document.getElementById("voteStatus");
  const form = document.getElementById("voteForm");
  const resultsBox = document.getElementById("voteResults");
  const resultsList = document.getElementById("voteResultsList");
  const selects = ["firstId", "secondId", "thirdId"].map((name) =>
    form.querySelector(`select[name="${name}"]`),
  );

  async function request(path, options) {
    const response = await fetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || "Er ging iets mis. Probeer opnieuw.");
    }
    return data;
  }

  function fillSelects(contestants) {
    for (const select of selects) {
      select.replaceChildren();
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Kies een deelnemer";
      select.append(placeholder);
      for (const contestant of contestants) {
        const option = document.createElement("option");
        option.value = String(contestant.id);
        option.textContent = contestant.name;
        select.append(option);
      }
    }
    syncExclusiveChoices();
  }

  function syncExclusiveChoices() {
    const kept = new Set();
    for (const select of selects) {
      if (select.value && kept.has(select.value)) {
        select.value = "";
      }
      if (select.value) kept.add(select.value);
    }
    selects.forEach((select, index) => {
      const taken = new Set(
        selects
          .filter((_, other) => other !== index)
          .map((other) => other.value)
          .filter(Boolean),
      );
      for (const option of select.options) {
        if (!option.value) continue;
        option.disabled = taken.has(option.value);
      }
    });
  }

  function renderResults(results) {
    resultsList.replaceChildren();
    for (const row of results) {
      const item = document.createElement("li");
      item.textContent = `${row.place}. ${row.name} — ${row.points} ${row.points === 1 ? "punt" : "punten"}`;
      resultsList.append(item);
    }
    resultsBox.hidden = results.length === 0;
  }

  async function refresh() {
    const data = await request("/api/vote");
    form.hidden = true;
    resultsBox.hidden = true;
    if (data.open && data.voted) {
      status.textContent = "Bedankt, je stem is binnen.";
      return;
    }
    if (data.open) {
      status.textContent = "De stemming is open. Kies drie verschillende namen.";
      fillSelects(data.contestants);
      form.hidden = false;
      return;
    }
    if (data.status === "closed" && data.showResults && data.results) {
      status.textContent = "De stemming is gesloten.";
      renderResults(data.results);
      return;
    }
    if (data.status === "closed") {
      status.textContent = "De stemming is gesloten. De uitslag volgt.";
      return;
    }
    status.textContent = "De stemming is nog niet begonnen.";
  }

  for (const select of selects) {
    select.addEventListener("change", syncExclusiveChoices);
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const firstId = Number(selects[0].value);
    const secondId = Number(selects[1].value);
    const thirdId = Number(selects[2].value);
    if (!firstId || !secondId || !thirdId) {
      status.textContent = "Kies je top-3: eerste, tweede en derde plaats.";
      return;
    }
    if (new Set([firstId, secondId, thirdId]).size !== 3) {
      status.textContent = "Kies drie verschillende deelnemers.";
      return;
    }
    status.textContent = "Stem versturen…";
    try {
      await request("/api/vote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstId, secondId, thirdId }),
      });
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    }
  });

  refresh().catch((error) => {
    status.textContent = error.message;
  });
})();
